import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TrustedActionRepositoryV1 } from "@teyrin/actions";
import type { TrustedChatToolV1 } from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type { JsonObject } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import { LocalStateStore } from "@teyrin/local-state";

import type { ToolWriteRequestV1 } from "../src/main/connector-tools.js";
import {
  DeployCredentials,
  DeployCredentialsError,
} from "../src/main/deploy-credentials.js";
import {
  buildDeployTools,
  cleanRelative,
  collectHostDirectoryFiles,
  DEPLOY_LIMITS_V1,
  readHostFile,
  type CloudflareDeployServiceV1,
  type DeployCollectionV1,
  type DeployToolContextV1,
} from "../src/main/deploy-tools.js";
import {
  ToolWriteGate,
  type ToolApprovalDecisionV1,
} from "../src/main/tool-approval.js";

const scope = {
  tenantId: "tenant_test",
  userId: "user_test",
  workspaceId: "workspace_test",
} as const;
const authority = { deviceId: "device_test", scope, sessionEpoch: 1 };
const VERCEL_TOKEN = ["vcl", "fixture", "token", "0123456789"].join("_");
const NETLIFY_TOKEN = ["nfy", "fixture", "token", "9876543210"].join("_");
const CLOUDFLARE_TOKEN = ["cf", "fixture", "token", "abcdef012345"].join("_");
const TEAM_ID = "team_fixtureTeam123";

/* ------------------------------ helpers ------------------------------ */

/** Real AES-256-GCM, standing in for Electron's safeStorage. */
function aesEncryption(available = true) {
  const key = randomBytes(32);
  return {
    available: () => available,
    decrypt: (encrypted: Buffer) => {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        encrypted.subarray(0, 12),
      );
      decipher.setAuthTag(encrypted.subarray(12, 28));
      return Buffer.concat([
        decipher.update(encrypted.subarray(28)),
        decipher.final(),
      ]).toString("utf8");
    },
    encrypt: (plaintext: string) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
  };
}

function temporary(prefix: string): { path: string; cleanup: () => void } {
  const path = mkdtempSync(join(tmpdir(), `teyrin-${prefix}-`));
  return {
    cleanup: () => rmSync(path, { force: true, recursive: true }),
    path,
  };
}

function allBytesUnder(directory: string): string {
  return readdirSync(directory)
    .map((name) => readFileSync(join(directory, name)).toString("latin1"))
    .join("\n");
}

function write(root: string, path: string, content: string | Buffer): void {
  const full = join(root, ...path.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

/** A built site with plenty of things that must never be uploaded. */
function makeSite(root: string): void {
  write(root, "dist/index.html", "<h1>Hello</h1>");
  write(root, "dist/assets/app.js", "console.log('hi')");
  write(root, "dist/assets/logo.png", Buffer.from([1, 2, 3, 4]));
  write(root, "dist/.env", `API_KEY=${VERCEL_TOKEN}`);
  write(root, "dist/.env.local", "LOCAL=1");
  write(root, "dist/.env.example", "EXAMPLE=1");
  write(root, "dist/.ENV.", "WINDOWS_TRAILING_DOT=1");
  write(root, "dist/server.pem", ["-----BEGIN", "PRIVATE KEY-----"].join(" "));
  write(root, "dist/deploy.key", "key");
  write(root, "dist/id_rsa", "ssh");
  write(root, "dist/secrets.json", "{}");
  write(root, "dist/.git/config", "[core]");
  write(root, "dist/node_modules/pkg/index.js", "x");
  write(root, "dist/nested/.npmrc", "//registry:_authToken=abc");
  write(root, "dist/.dev.vars", "SECRET=1");
  write(root, "outside/secret.txt", "TOP SECRET");
  write(
    root,
    "src/worker.js",
    "export default { fetch() { return new Response('ok'); } };",
  );
  write(root, ".env", "ROOT_SECRET=1");
}

function harness(decisions: ToolApprovalDecisionV1[]) {
  const directory = mkdtempSync(join(tmpdir(), "teyrin-deploy-ledger-"));
  const store = new LocalStateStore({
    databasePath: join(directory, "state.sqlite"),
    keyProvider: {
      getProfileKey: () => ({
        key: new Uint8Array(32).fill(5),
        keyId: "key_test",
      }),
    },
    profileId: "deploy_test",
  });
  const ledger = new TrustedActionRepositoryV1(store, scope);
  const asked: ToolWriteRequestV1[] = [];
  const allowed = new Set<string>();
  const gate = new ToolWriteGate({
    approve: async (shown) => {
      asked.push(shown);
      return decisions.shift() ?? { alwaysAllow: false, approved: false };
    },
    authority,
    ledger,
    preferences: {
      allowAlways: (tool) => allowed.add(tool),
      isAlwaysAllowed: (tool) => allowed.has(tool),
    },
    taskId: "task_chat",
  });
  return {
    allowed,
    asked,
    close: () => {
      store.close();
      rmSync(directory, { force: true, recursive: true });
    },
    gate,
    ledger,
  };
}

function fakeCloudflare(options: { failWith?: string } = {}) {
  const pages: Parameters<CloudflareDeployServiceV1["deployPages"]>[0][] = [];
  const workers: Parameters<CloudflareDeployServiceV1["deployWorker"]>[0][] =
    [];
  const service: CloudflareDeployServiceV1 = {
    accountLabel: "account 0123abcd",
    async deployPages(input) {
      if (options.failWith) throw new Error(options.failWith);
      pages.push(input);
      return {
        deploymentId: "dep-1",
        environment: "production",
        projectName: input.projectName,
        url: `https://abc.${input.projectName}.pages.dev`,
      };
    },
    async deployWorker(input) {
      if (options.failWith) throw new Error(options.failWith);
      workers.push(input);
      return {
        id: input.scriptName,
        scriptName: input.scriptName,
        url: `https://${input.scriptName}.me.workers.dev`,
      };
    },
    async listProjects() {
      return {
        pages: [
          {
            name: "site",
            productionBranch: "main",
            url: "https://site.pages.dev",
          },
        ],
        workers: [{ modifiedOn: "2026-08-14T12:00:00.000Z", name: "edge" }],
      };
    },
  };
  return { pages, service, workers };
}

function find(tools: readonly TrustedChatToolV1[], name: string) {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} should exist`);
  return tool;
}

function call(tool: TrustedChatToolV1, args: JsonObject, id: string) {
  return tool.execute(args, undefined, {
    toolCallId: id,
  } as Parameters<TrustedChatToolV1["execute"]>[2]);
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function trySymlink(
  target: string,
  path: string,
  type: "dir" | "file" | "junction",
): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false;
  }
}

function contextFor(
  root: string,
  gate: DeployToolContextV1["gate"],
  extra: Partial<DeployToolContextV1> = {},
): DeployToolContextV1 {
  return {
    activeWorkspaceId: "ws_000000000001",
    gate,
    maxResultBytes: 32 * 1024,
    resolveWorkspaceRoot: (id) => (id === "ws_000000000001" ? root : undefined),
    ...extra,
  };
}

/* ------------------------- encrypted credentials ------------------------- */

test("deploy credentials are encrypted at rest and status never returns a token", async () => {
  const dir = temporary("deploy-creds");
  try {
    const credentials = new DeployCredentials({
      directory: dir.path,
      encryption: aesEncryption(),
      now: () => new Date("2026-11-28T00:00:00.000Z"),
    });
    assert.deepEqual(credentials.status(), {
      netlify: { configured: false },
      vercel: { configured: false },
    });
    credentials.saveVercel({ teamId: TEAM_ID, token: VERCEL_TOKEN });
    credentials.saveNetlify({ token: NETLIFY_TOKEN });
    const status = credentials.status();
    assert.deepEqual(status, {
      netlify: { configured: true, updatedAt: "2026-11-28T00:00:00.000Z" },
      vercel: {
        configured: true,
        teamId: TEAM_ID,
        updatedAt: "2026-11-28T00:00:00.000Z",
      },
    });
    const statusText = JSON.stringify(status);
    assert.ok(!statusText.includes(VERCEL_TOKEN));
    assert.ok(!statusText.includes(NETLIFY_TOKEN));

    const onDisk = allBytesUnder(dir.path);
    assert.ok(onDisk.length > 0);
    for (const secret of [VERCEL_TOKEN, NETLIFY_TOKEN, TEAM_ID]) {
      assert.ok(!onDisk.includes(secret), "no plaintext on disk");
    }
    assert.ok(
      !Buffer.from(onDisk, "latin1")
        .toString("base64")
        .includes(Buffer.from(VERCEL_TOKEN).toString("base64")),
    );

    assert.equal(
      await credentials.withVercelToken(async (token, options) => {
        assert.equal(token, VERCEL_TOKEN);
        assert.equal(options.teamId, TEAM_ID);
        return "ok";
      }),
      "ok",
    );
    assert.equal(
      await credentials.withNetlifyToken(async (token) => token.length),
      NETLIFY_TOKEN.length,
    );

    credentials.removeVercel();
    assert.equal(credentials.status().vercel.configured, false);
    assert.equal(credentials.status().netlify.configured, true);
    await assert.rejects(
      credentials.withVercelToken(async () => "never"),
      (error: unknown) =>
        error instanceof DeployCredentialsError &&
        error.code === "credential_missing",
    );
    credentials.removeNetlify();
    assert.equal(credentials.status().netlify.configured, false);
    assert.deepEqual(readdirSync(dir.path), []);
  } finally {
    dir.cleanup();
  }
});

test("deploy credentials fail closed without secure storage and reject bad input", () => {
  const dir = temporary("deploy-creds-closed");
  try {
    const unavailable = new DeployCredentials({
      directory: dir.path,
      encryption: aesEncryption(false),
    });
    assert.throws(
      () => unavailable.saveVercel({ token: VERCEL_TOKEN }),
      (error: unknown) =>
        error instanceof DeployCredentialsError &&
        error.code === "secure_storage_unavailable" &&
        !error.message.includes(VERCEL_TOKEN),
    );
    assert.deepEqual(readdirSync(dir.path), []);

    const credentials = new DeployCredentials({
      directory: dir.path,
      encryption: aesEncryption(),
    });
    for (const token of [
      "",
      "short",
      "has space in token",
      "x".repeat(5_000),
    ]) {
      assert.throws(
        () => credentials.saveNetlify({ token }),
        (error: unknown) =>
          error instanceof DeployCredentialsError &&
          error.code === "invalid_credential",
      );
    }
    assert.throws(
      () =>
        credentials.saveVercel({ teamId: "bad team!", token: VERCEL_TOKEN }),
      DeployCredentialsError,
    );
    // A damaged file counts as not connected, never as a crash or a leak.
    credentials.saveNetlify({ token: NETLIFY_TOKEN });
    const [file] = readdirSync(dir.path);
    writeFileSync(join(dir.path, file!), "{not json");
    assert.equal(credentials.status().netlify.configured, false);
  } finally {
    dir.cleanup();
  }
});

test("a failure inside withToken can never carry the token", async () => {
  const dir = temporary("deploy-creds-redact");
  try {
    const credentials = new DeployCredentials({
      directory: dir.path,
      encryption: aesEncryption(),
    });
    credentials.saveNetlify({ token: NETLIFY_TOKEN });
    await assert.rejects(
      credentials.withNetlifyToken(async (token) => {
        throw new Error(`upstream said no to ${token} (Bearer ${token})`);
      }),
      (error: unknown) =>
        error instanceof Error &&
        !error.message.includes(NETLIFY_TOKEN) &&
        error.message.includes("[redacted]"),
    );
  } finally {
    dir.cleanup();
  }
});

/* ------------------------- safe file collection ------------------------- */

test("collector uploads built files but never secrets, git data or dependencies", async () => {
  const dir = temporary("deploy-collect");
  try {
    makeSite(dir.path);
    const { files, skipped } = await collectHostDirectoryFiles(
      dir.path,
      "dist",
    );
    assert.deepEqual(
      files.map((file) => file.path),
      ["assets/app.js", "assets/logo.png", "index.html"],
    );
    const skippedPaths = skipped.map((item) => item.path).sort();
    for (const expected of [
      ".env",
      ".env.local",
      ".env.example",
      ".ENV.",
      "server.pem",
      "deploy.key",
      "id_rsa",
      "secrets.json",
      ".git",
      "node_modules",
      "nested/.npmrc",
      ".dev.vars",
    ]) {
      assert.ok(skippedPaths.includes(expected), `${expected} must be skipped`);
    }
    assert.equal(
      skipped.find((item) => item.path === ".git")?.reason,
      "git_metadata",
    );
    assert.equal(
      skipped.find((item) => item.path === ".env")?.reason,
      "secret_file",
    );
    for (const file of files) {
      assert.ok(!file.content.toString("latin1").includes(VERCEL_TOKEN));
    }
  } finally {
    dir.cleanup();
  }
});

test("collector refuses traversal, absolute paths and protected folders", async () => {
  const dir = temporary("deploy-traversal");
  try {
    makeSite(dir.path);
    for (const bad of [
      "../outside",
      "dist/../../outside",
      "..",
      "/etc",
      "C:\\Windows",
      "C:/Windows",
      "~/secrets",
      "dist/.git",
      ".git",
      "dist/node_modules",
      "dist\\..\\..\\outside",
    ]) {
      await assert.rejects(
        collectHostDirectoryFiles(dir.path, bad),
        TypeError,
        `${bad} must be refused`,
      );
    }
    await assert.rejects(
      collectHostDirectoryFiles(dir.path, "missing"),
      /does not exist/u,
    );
    await assert.rejects(
      collectHostDirectoryFiles(dir.path, "dist/index.html"),
      /not a plain folder/u,
    );
    assert.throws(() => cleanRelative("a/../b", false), TypeError);
    assert.equal(cleanRelative(".", true), "");
    assert.equal(cleanRelative("dist\\sub//x", false), "dist/sub/x");
    // Protected single files.
    for (const bad of [
      ".env",
      "dist/.env.local",
      "dist/server.pem",
      "../x.js",
    ]) {
      await assert.rejects(readHostFile(dir.path, bad), TypeError);
    }
    assert.equal(
      (await readHostFile(dir.path, "src/worker.js"))
        .toString("utf8")
        .includes("Response"),
      true,
    );
  } finally {
    dir.cleanup();
  }
});

test("collector never follows symlinks out of the folder", async () => {
  const dir = temporary("deploy-symlink");
  try {
    makeSite(dir.path);
    const fileLink = trySymlink(
      join(dir.path, "outside", "secret.txt"),
      join(dir.path, "dist", "link.txt"),
      "file",
    );
    const dirLink = trySymlink(
      join(dir.path, "outside"),
      join(dir.path, "dist", "linked-dir"),
      "junction",
    );
    const { files, skipped } = await collectHostDirectoryFiles(
      dir.path,
      "dist",
    );
    assert.ok(
      files.every((file) => !file.content.toString().includes("TOP SECRET")),
      "linked content must not be read",
    );
    assert.ok(files.every((file) => !file.path.startsWith("linked-dir")));
    if (fileLink)
      assert.equal(
        skipped.find((item) => item.path === "link.txt")?.reason,
        "symlink",
      );
    if (dirLink)
      assert.equal(
        skipped.find((item) => item.path === "linked-dir")?.reason,
        "symlink",
      );
    // A deploy folder that is itself a link is refused.
    if (dirLink) {
      await assert.rejects(
        collectHostDirectoryFiles(dir.path, "dist/linked-dir"),
        /not a plain folder/u,
      );
    }
  } finally {
    dir.cleanup();
  }
});

test("collector enforces the file count, per-file and total size limits", async () => {
  const dir = temporary("deploy-limits");
  try {
    for (let index = 0; index <= DEPLOY_LIMITS_V1.maxFiles; index += 1) {
      write(dir.path, `many/f${index}.txt`, "x");
    }
    await assert.rejects(
      collectHostDirectoryFiles(dir.path, "many"),
      /more than 2000 files/u,
    );
    write(
      dir.path,
      "big/huge.bin",
      Buffer.alloc(DEPLOY_LIMITS_V1.maxFileBytes + 1),
    );
    await assert.rejects(
      collectHostDirectoryFiles(dir.path, "big"),
      /larger than 10\.0 MB/u,
    );
    for (let index = 0; index < 6; index += 1) {
      write(dir.path, `total/f${index}.bin`, Buffer.alloc(9 * 1024 * 1024));
    }
    await assert.rejects(
      collectHostDirectoryFiles(dir.path, "total"),
      /larger than 50\.0 MB/u,
    );
  } finally {
    dir.cleanup();
  }
});

/* ------------------------------ tool set ------------------------------ */

test("a provider's deploy tools exist only when that provider is connected", () => {
  const { close, gate } = harness([]);
  const dir = temporary("deploy-set");
  try {
    const names = (extra: Partial<DeployToolContextV1>) =>
      buildDeployTools(contextFor(dir.path, gate, extra))
        .map((tool) => tool.name)
        .sort();
    assert.deepEqual(names({}), []);
    assert.deepEqual(names({ cloudflare: fakeCloudflare().service }), [
      "cloudflare.deploy_pages",
      "cloudflare.deploy_worker",
      "cloudflare.list_projects",
    ]);
    const credentials = new DeployCredentials({
      directory: dir.path,
      encryption: aesEncryption(),
    });
    assert.deepEqual(names({ credentials }), []);
    credentials.saveVercel({ token: VERCEL_TOKEN });
    assert.deepEqual(names({ credentials }), ["deploy.vercel"]);
    credentials.saveNetlify({ token: NETLIFY_TOKEN });
    assert.deepEqual(names({ credentials }), [
      "deploy.netlify",
      "deploy.vercel",
    ]);
    const tools = buildDeployTools(
      contextFor(dir.path, gate, {
        cloudflare: fakeCloudflare().service,
        credentials,
      }),
    );
    assert.equal(tools.length, 5);
    for (const tool of tools) {
      assert.equal(
        tool.effectClass,
        tool.name === "cloudflare.list_projects" ? "read" : "write",
      );
    }
  } finally {
    dir.cleanup();
    close();
  }
});

test("cloudflare.list_projects reads without asking", async () => {
  const { asked, close, gate } = harness([]);
  const dir = temporary("deploy-list");
  try {
    const tools = buildDeployTools(
      contextFor(dir.path, gate, { cloudflare: fakeCloudflare().service }),
    );
    const result = await call(
      find(tools, "cloudflare.list_projects"),
      {},
      "call_list",
    );
    assert.equal(result.status, "success");
    assert.match(
      result.content,
      /site \(production branch main\) https:\/\/site\.pages\.dev/u,
    );
    assert.match(result.content, /edge/u);
    assert.equal(asked.length, 0);
  } finally {
    dir.cleanup();
    close();
  }
});

/* ------------------------------ Cloudflare ------------------------------ */

test("Pages deploy shows the exact files, uploads only those, and respects decline", async () => {
  const { asked, close, gate, ledger } = harness([
    { alwaysAllow: false, approved: false },
    { alwaysAllow: false, approved: true },
  ]);
  const dir = temporary("deploy-pages");
  try {
    makeSite(dir.path);
    const cloudflare = fakeCloudflare();
    const tools = buildDeployTools(
      contextFor(dir.path, gate, { cloudflare: cloudflare.service }),
    );
    const pages = find(tools, "cloudflare.deploy_pages");
    const args = { directory: "dist", project_name: "my-site" };

    const declined = await call(pages, args, "call_decline");
    assert.equal(declined.status, "error");
    assert.match(declined.content, /declined/u);
    assert.equal(cloudflare.pages.length, 0, "nothing was uploaded");

    const approved = await call(pages, args, "call_ok");
    assert.equal(approved.status, "success");
    assert.match(approved.content, /https:\/\/abc\.my-site\.pages\.dev/u);
    assert.equal(cloudflare.pages.length, 1);
    const input = cloudflare.pages[0]!;
    assert.equal(input.projectName, "my-site");
    assert.equal(input.createProjectIfMissing, true);
    assert.deepEqual(input.files.map((file) => file.path).sort(), [
      "assets/app.js",
      "assets/logo.png",
      "index.html",
    ]);

    const card = asked[1]!;
    assert.equal(card.toolName, "cloudflare.deploy_pages");
    assert.match(card.destination, /Cloudflare Pages/u);
    const text = card.fields
      .map((field) => `${field.label}: ${field.value}`)
      .join("\n");
    assert.match(text, /index\.html \(14 B\)/u);
    assert.match(text, /assets\/app\.js/u);
    assert.match(text, /Not uploaded: .*secret files/u);
    assert.match(text, /Files: 3 files/u);
    assert.ok(!text.includes(".env=") && !text.includes("API_KEY"));
    assert.equal(ledger.list().length, 2);
  } finally {
    dir.cleanup();
    close();
  }
});

test("always allow skips the card for later deploys but still freezes and filters files", async () => {
  const { allowed, asked, close, gate } = harness([
    { alwaysAllow: true, approved: true },
  ]);
  const dir = temporary("deploy-always");
  try {
    makeSite(dir.path);
    const cloudflare = fakeCloudflare();
    let collectorCalls = 0;
    const tools = buildDeployTools(
      contextFor(dir.path, gate, {
        cloudflare: cloudflare.service,
        // A custom collector that tries to hand back secrets and a bad path.
        async collectDirectoryFiles(): Promise<DeployCollectionV1> {
          collectorCalls += 1;
          return {
            files: [
              { content: Buffer.from("<p>ok</p>"), path: "index.html" },
              { content: Buffer.from("SECRET=1"), path: ".env" },
              { content: Buffer.from("k"), path: "keys/server.pem" },
              { content: Buffer.from("g"), path: ".git/HEAD" },
            ],
            skipped: [],
          };
        },
      }),
    );
    const pages = find(tools, "cloudflare.deploy_pages");
    const args = {
      branch: "preview-1",
      directory: "dist",
      project_name: "my-site",
    };
    assert.equal((await call(pages, args, "call_1")).status, "success");
    assert.equal((await call(pages, args, "call_2")).status, "success");
    assert.ok(allowed.has("cloudflare.deploy_pages"));
    assert.equal(asked.length, 1, "the second deploy needed no card");
    assert.equal(
      collectorCalls,
      2,
      "files are collected once per call, before approval",
    );
    for (const input of cloudflare.pages) {
      assert.deepEqual(
        input.files.map((file) => file.path),
        ["index.html"],
      );
      assert.equal(input.branch, "preview-1");
    }
  } finally {
    dir.cleanup();
    close();
  }
});

test("a deploy that names a bad project or escapes the workspace is refused before any card", async () => {
  const { asked, close, gate } = harness([
    { alwaysAllow: false, approved: true },
  ]);
  const dir = temporary("deploy-refuse");
  try {
    makeSite(dir.path);
    const cloudflare = fakeCloudflare();
    const tools = buildDeployTools(
      contextFor(dir.path, gate, { cloudflare: cloudflare.service }),
    );
    const pages = find(tools, "cloudflare.deploy_pages");
    let id = 0;
    const badArgs: readonly JsonObject[] = [
      { directory: "dist", project_name: "Bad_Name" },
      { directory: "../outside", project_name: "ok" },
      { directory: "/etc", project_name: "ok" },
      { directory: ".git", project_name: "ok" },
      { directory: "missing", project_name: "ok" },
      { branch: "bad branch", directory: "dist", project_name: "ok" },
      { directory: "dist", project: "ws_unknown00000", project_name: "ok" },
    ];
    for (const args of badArgs) {
      const result = await call(pages, args, `call_bad_${(id += 1)}`);
      assert.equal(result.status, "error", JSON.stringify(args));
    }
    assert.equal(asked.length, 0);
    assert.equal(cloudflare.pages.length, 0);
  } finally {
    dir.cleanup();
    close();
  }
});

test("Worker deploy sends the approved module and refuses protected or non-JS files", async () => {
  const { asked, close, gate } = harness([
    { alwaysAllow: false, approved: true },
  ]);
  const dir = temporary("deploy-worker");
  try {
    makeSite(dir.path);
    const cloudflare = fakeCloudflare();
    const tools = buildDeployTools(
      contextFor(dir.path, gate, { cloudflare: cloudflare.service }),
    );
    const worker = find(tools, "cloudflare.deploy_worker");
    for (const [index, entry_file] of [
      ".env",
      "dist/.env.local",
      "dist/index.html",
      "../x.js",
      "dist/server.pem",
      "src/missing.js",
    ].entries()) {
      const refused = await call(
        worker,
        { entry_file, script_name: "edge-api" },
        `call_refused_${index}`,
      );
      assert.equal(refused.status, "error", entry_file);
    }
    assert.equal(asked.length, 0);
    const result = await call(
      worker,
      {
        compatibility_date: "2026-05-01",
        entry_file: "src/worker.js",
        script_name: "edge-api",
      },
      "call_worker",
    );
    assert.equal(result.status, "success");
    assert.match(result.content, /https:\/\/edge-api\.me\.workers\.dev/u);
    assert.deepEqual(cloudflare.workers[0], {
      compatibilityDate: "2026-05-01",
      entryName: "worker.js",
      moduleContent:
        "export default { fetch() { return new Response('ok'); } };",
      scriptName: "edge-api",
    });
    assert.equal(asked[0]!.toolName, "cloudflare.deploy_worker");
    assert.match(
      asked[0]!.fields.map((field) => field.value).join("\n"),
      /src\/worker\.js/u,
    );
  } finally {
    dir.cleanup();
    close();
  }
});

/* ------------------------------ Vercel ------------------------------ */

function deployCredentials(directory: string) {
  const credentials = new DeployCredentials({
    directory,
    encryption: aesEncryption(),
  });
  credentials.saveVercel({ teamId: TEAM_ID, token: VERCEL_TOKEN });
  credentials.saveNetlify({ token: NETLIFY_TOKEN });
  return credentials;
}

test("Vercel deploy uploads each unique file by SHA-1, creates the deployment and never leaks the token", async () => {
  const { asked, close, gate, ledger } = harness([
    { alwaysAllow: false, approved: true },
  ]);
  const dir = temporary("deploy-vercel");
  const secrets = temporary("deploy-vercel-secrets");
  try {
    makeSite(dir.path);
    write(dir.path, "dist/copy.html", "<h1>Hello</h1>");
    const requests: {
      body?: unknown;
      headers: Headers;
      method?: string;
      url: string;
    }[] = [];
    const credentials = deployCredentials(secrets.path);
    const tools = buildDeployTools(
      contextFor(dir.path, gate, {
        credentials,
        fetchImplementation: async (input, init) => {
          requests.push({
            ...(init?.body === undefined ? {} : { body: init.body }),
            headers: new Headers(init?.headers),
            ...(init?.method ? { method: init.method } : {}),
            url: String(input),
          });
          assert.equal(init?.redirect, "manual");
          return String(input).includes("/v2/files")
            ? json({})
            : json({
                alias: ["my-site.vercel.app"],
                id: "dpl_1",
                readyState: "QUEUED",
                url: "my-site-abc123.vercel.app",
              });
        },
      }),
    );
    const result = await call(
      find(tools, "deploy.vercel"),
      { directory: "dist", project_name: "my-site", target: "production" },
      "call_vercel",
    );
    assert.equal(result.status, "success");
    assert.match(result.content, /https:\/\/my-site\.vercel\.app/u);

    const uploads = requests.filter((request) =>
      request.url.includes("/v2/files"),
    );
    // index.html and copy.html share content, so 3 unique digests for 4 files.
    assert.equal(uploads.length, 3);
    for (const upload of uploads) {
      assert.ok(
        upload.url.startsWith(
          "https://api.vercel.com/v2/files?teamId=team_fixtureTeam123",
        ),
      );
      assert.match(upload.headers.get("x-vercel-digest")!, /^[0-9a-f]{40}$/u);
      assert.equal(
        upload.headers.get("authorization"),
        `Bearer ${VERCEL_TOKEN}`,
      );
    }
    const deployment = requests.at(-1)!;
    assert.ok(
      deployment.url.startsWith(
        "https://api.vercel.com/v13/deployments?teamId=team_fixtureTeam123&skipAutoDetectionConfirmation=1",
      ),
    );
    const body = JSON.parse(String(deployment.body)) as {
      files: { file: string; sha: string; size: number }[];
      name: string;
      target?: string;
    };
    assert.equal(body.name, "my-site");
    assert.equal(body.target, "production");
    assert.deepEqual(body.files.map((file) => file.file).sort(), [
      "assets/app.js",
      "assets/logo.png",
      "copy.html",
      "index.html",
    ]);
    assert.ok(
      requests.every((request) =>
        request.url.startsWith("https://api.vercel.com/"),
      ),
    );

    // Rule 1: the token is in no card, ledger record or result.
    const everything = JSON.stringify({ asked, ledger: ledger.list(), result });
    assert.ok(!everything.includes(VERCEL_TOKEN));
    assert.match(asked[0]!.question, /PRODUCTION/u);
    assert.equal(asked[0]!.destination, `Vercel · team ${TEAM_ID}`);
  } finally {
    dir.cleanup();
    secrets.cleanup();
    close();
  }
});

test("Vercel defaults to a preview deployment", async () => {
  const { asked, close, gate } = harness([
    { alwaysAllow: false, approved: true },
  ]);
  const dir = temporary("deploy-vercel-preview");
  const secrets = temporary("deploy-vercel-preview-secrets");
  try {
    makeSite(dir.path);
    let deploymentBody: Record<string, unknown> = {};
    const tools = buildDeployTools(
      contextFor(dir.path, gate, {
        credentials: deployCredentials(secrets.path),
        fetchImplementation: async (input, init) => {
          if (String(input).includes("/v13/deployments")) {
            deploymentBody = JSON.parse(String(init?.body)) as Record<
              string,
              unknown
            >;
            return json({ id: "dpl_2", url: "my-site-git-x.vercel.app" });
          }
          return json({});
        },
      }),
    );
    const result = await call(
      find(tools, "deploy.vercel"),
      { directory: "dist", project_name: "my-site" },
      "call_preview",
    );
    assert.equal(result.status, "success");
    assert.match(result.content, /https:\/\/my-site-git-x\.vercel\.app/u);
    assert.equal(deploymentBody["target"], undefined);
    assert.match(asked[0]!.question, /preview/u);
  } finally {
    dir.cleanup();
    secrets.cleanup();
    close();
  }
});

/* ------------------------------ Netlify ------------------------------ */

test("Netlify deploy sends a digest manifest, uploads only the files it asks for and returns the deploy URL", async () => {
  const { asked, close, gate, ledger } = harness([
    { alwaysAllow: false, approved: true },
  ]);
  const dir = temporary("deploy-netlify");
  const secrets = temporary("deploy-netlify-secrets");
  try {
    makeSite(dir.path);
    const requests: {
      body?: unknown;
      headers: Headers;
      method?: string;
      url: string;
    }[] = [];
    let required: string[] = [];
    const tools = buildDeployTools(
      contextFor(dir.path, gate, {
        credentials: deployCredentials(secrets.path),
        fetchImplementation: async (input, init) => {
          requests.push({
            ...(init?.body === undefined ? {} : { body: init.body }),
            headers: new Headers(init?.headers),
            ...(init?.method ? { method: init.method } : {}),
            url: String(input),
          });
          if (init?.method === "POST") {
            const body = JSON.parse(String(init.body)) as {
              draft: boolean;
              files: Record<string, string>;
            };
            // Netlify already has the app bundle; it needs the other two.
            required = Object.entries(body.files)
              .filter(([path]) => path !== "/assets/app.js")
              .map(([, sha]) => sha);
            return json({
              deploy_ssl_url: "https://abc123--my-site.netlify.app",
              id: "5f0e1a2b3c4d",
              required,
              ssl_url: "https://my-site.netlify.app",
              state: "uploading",
            });
          }
          return json({});
        },
      }),
    );
    const result = await call(
      find(tools, "deploy.netlify"),
      { directory: "dist", site_id: "my-site.netlify.app", title: "Launch" },
      "call_netlify",
    );
    assert.equal(result.status, "success");
    assert.match(result.content, /https:\/\/abc123--my-site\.netlify\.app/u);
    const create = requests[0]!;
    assert.equal(
      create.url,
      "https://api.netlify.com/api/v1/sites/my-site.netlify.app/deploys?title=Launch",
    );
    const createBody = JSON.parse(String(create.body)) as {
      draft: boolean;
      files: Record<string, string>;
    };
    assert.equal(createBody.draft, true, "defaults to a draft preview");
    assert.deepEqual(Object.keys(createBody.files).sort(), [
      "/assets/app.js",
      "/assets/logo.png",
      "/index.html",
    ]);
    assert.match(createBody.files["/index.html"]!, /^[0-9a-f]{40}$/u);
    const uploads = requests.slice(1);
    assert.deepEqual(
      uploads.map((upload) => upload.method),
      ["PUT", "PUT"],
    );
    assert.deepEqual(uploads.map((upload) => upload.url).sort(), [
      "https://api.netlify.com/api/v1/deploys/5f0e1a2b3c4d/files/assets/logo.png",
      "https://api.netlify.com/api/v1/deploys/5f0e1a2b3c4d/files/index.html",
    ]);
    for (const request of requests) {
      assert.equal(
        request.headers.get("authorization"),
        `Bearer ${NETLIFY_TOKEN}`,
      );
    }
    const everything = JSON.stringify({ asked, ledger: ledger.list(), result });
    assert.ok(!everything.includes(NETLIFY_TOKEN));
    assert.match(asked[0]!.question, /draft preview/u);
  } finally {
    dir.cleanup();
    secrets.cleanup();
    close();
  }
});

test("Netlify production deploys return the live site address", async () => {
  const { close, gate } = harness([{ alwaysAllow: false, approved: true }]);
  const dir = temporary("deploy-netlify-prod");
  const secrets = temporary("deploy-netlify-prod-secrets");
  try {
    makeSite(dir.path);
    let draft: unknown;
    const tools = buildDeployTools(
      contextFor(dir.path, gate, {
        credentials: deployCredentials(secrets.path),
        fetchImplementation: async (_input, init) => {
          draft = (JSON.parse(String(init?.body)) as { draft: boolean }).draft;
          return json({
            deploy_ssl_url: "https://abc--my-site.netlify.app",
            id: "5f0e1a2b3c4d",
            required: [],
            ssl_url: "https://my-site.netlify.app",
          });
        },
      }),
    );
    const result = await call(
      find(tools, "deploy.netlify"),
      {
        directory: "dist",
        site_id: "11111111-2222-3333-4444-555555555555",
        target: "production",
      },
      "call_prod",
    );
    assert.equal(result.status, "success");
    assert.equal(draft, false);
    assert.match(result.content, /Link: https:\/\/my-site\.netlify\.app/u);
  } finally {
    dir.cleanup();
    secrets.cleanup();
    close();
  }
});

/* ------------------------- Rule 1 in error paths ------------------------- */

test("no provider error, card or result ever contains a token", async () => {
  const { asked, close, gate, ledger } = harness([
    { alwaysAllow: true, approved: true },
    { alwaysAllow: true, approved: true },
    { alwaysAllow: true, approved: true },
    { alwaysAllow: true, approved: true },
  ]);
  const dir = temporary("deploy-redact");
  const secrets = temporary("deploy-redact-secrets");
  try {
    makeSite(dir.path);
    const everyToken = [VERCEL_TOKEN, NETLIFY_TOKEN, CLOUDFLARE_TOKEN];
    const outputs: string[] = [];

    // Vercel: the provider echoes the token back in its error message.
    const vercelTools = buildDeployTools(
      contextFor(dir.path, gate, {
        credentials: deployCredentials(secrets.path),
        fetchImplementation: async () =>
          json(
            {
              error: {
                message: `bad request for ${VERCEL_TOKEN} Bearer ${VERCEL_TOKEN}`,
              },
            },
            400,
          ),
      }),
    );
    outputs.push(
      JSON.stringify(
        await call(
          find(vercelTools, "deploy.vercel"),
          { directory: "dist", project_name: "my-site" },
          "call_e1",
        ),
      ),
    );
    // Vercel: the network layer fails with the token in the message.
    const crashing = buildDeployTools(
      contextFor(dir.path, gate, {
        credentials: deployCredentials(secrets.path),
        fetchImplementation: async () => {
          throw new Error(`socket closed while sending Bearer ${VERCEL_TOKEN}`);
        },
      }),
    );
    outputs.push(
      JSON.stringify(
        await call(
          find(crashing, "deploy.vercel"),
          { directory: "dist", project_name: "my-site" },
          "call_e2",
        ),
      ),
    );
    // Netlify: 401 and an echoing 500.
    for (const [index, status] of [401, 500].entries()) {
      const netlifyTools = buildDeployTools(
        contextFor(dir.path, gate, {
          credentials: deployCredentials(secrets.path),
          fetchImplementation: async () =>
            json({ message: `nope ${NETLIFY_TOKEN}` }, status),
        }),
      );
      outputs.push(
        JSON.stringify(
          await call(
            find(netlifyTools, "deploy.netlify"),
            { directory: "dist", site_id: "my-site.netlify.app" },
            `call_e3_${index}`,
          ),
        ),
      );
    }
    // Cloudflare: a service error that quotes a bearer token.
    const failing = fakeCloudflare({
      failWith: `request failed: Bearer ${CLOUDFLARE_TOKEN}`,
    });
    const cloudflareTools = buildDeployTools(
      contextFor(dir.path, gate, { cloudflare: failing.service }),
    );
    outputs.push(
      JSON.stringify(
        await call(
          find(cloudflareTools, "cloudflare.deploy_pages"),
          { directory: "dist", project_name: "my-site" },
          "call_e4",
        ),
      ),
    );
    outputs.push(
      JSON.stringify(
        await call(
          find(cloudflareTools, "cloudflare.deploy_worker"),
          { entry_file: "src/worker.js", script_name: "edge" },
          "call_e5",
        ),
      ),
    );

    for (const output of outputs) {
      assert.match(output, /"status":"error"/u);
      for (const token of everyToken) {
        assert.ok(!output.includes(token), "a token reached a tool result");
      }
    }
    const everything = JSON.stringify({ asked, ledger: ledger.list() });
    for (const token of everyToken) assert.ok(!everything.includes(token));
    // The failure is still useful: it says which service refused.
    assert.match(outputs[0]!, /Vercel refused the request \(HTTP 400/u);
    assert.match(
      outputs[2]!,
      /Netlify rejected the access token \(HTTP 401\)/u,
    );
  } finally {
    dir.cleanup();
    secrets.cleanup();
    close();
  }
});
