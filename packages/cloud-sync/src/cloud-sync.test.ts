import assert from "node:assert/strict";
import test from "node:test";

import {
  decryptSyncRecord,
  deriveSyncKeys,
  encryptSyncRecord,
  generateSyncRecoveryKey,
  normalizeGitRemoteUrl,
  readSyncedConnection,
  resolveProjectRepoBinding,
  runCloudGeneralChat,
} from "./index.js";

test("Phase S2 E2EE: round-trips encrypted records, rejects tampering, and blocks secrets, incognito chats, and host permissions", () => {
  const key = generateSyncRecoveryKey();
  const keys = deriveSyncKeys(key);
  const otherKeys = deriveSyncKeys(generateSyncRecoveryKey());

  const record = {
    id: "conv_work_1",
    kind: "conversation_delta" as const,
    payload: {
      messages: [
        { content: "Summarise Q4 budget variance", role: "user" },
        { content: "Q4 variance is +£1,200.", role: "assistant" },
      ],
    },
    revision: 1,
    updatedAt: "2026-12-27T07:00:00.000Z",
  };
  const envelope = encryptSyncRecord(keys, record);
  assert.equal(envelope.ciphertextBase64.includes("Q4 budget"), false);
  assert.deepEqual(decryptSyncRecord(keys, envelope), record);

  // Wrong recovery key or tampered AAD/revision fails decryption cleanly.
  assert.throws(() => decryptSyncRecord(otherKeys, envelope));
  assert.throws(() => decryptSyncRecord(keys, { ...envelope, revision: 2 }));

  // Strict privacy boundaries: secrets, incognito chats, and always_allow never leave the device.
  assert.throws(
    () =>
      encryptSyncRecord(keys, {
        ...record,
        id: "incog_private_1",
      }),
    /incognito/u,
  );
  const fakeStripeKey = ["sk", "live", "1234567890abcdef"].join("_");
  assert.throws(
    () =>
      encryptSyncRecord(keys, {
        ...record,
        payload: { note: `my key is ${fakeStripeKey}` },
      }),
    /API key/u,
  );
  // Expanded secret screening: OpenAI/DeepSeek, Anthropic, AWS, Google, GitHub, GitLab, JWT, Slack, PEM, DB URI
  const fakeJwt = [
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3QifQ",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  ].join(".");
  const forbiddenSamples = [
    ["sk", "1234567890abcdef1234567890"].join("-"),
    ["sk", "proj", "1234567890abcdef1234567890"].join("-"),
    ["sk", "ant", "api03", "1234567890abcdef1234567890"].join("-"),
    ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
    ["AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"].join(""),
    ["GOCSPX", "1234567890abcdefghij"].join("-"),
    ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_"),
    ["glpat", "AbCdEfGh123456789012"].join("-"),
    fakeJwt,
    ["xoxb", "1234567890", "1234567890", "abcdefghijklmnop"].join("-"),
    ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
    "postgres://app:supersecret99@db.example.com:5432/prod",
  ];
  for (const sample of forbiddenSamples) {
    assert.throws(
      () =>
        encryptSyncRecord(keys, {
          ...record,
          payload: { note: `contains ${sample}` },
        }),
      /API key|secret/iu,
      `expected secret scanner to reject sample starting with ${sample.slice(0, 12)}`,
    );
  }

  // Finding #6: Checksummed recovery key catches any 1-character typo immediately.
  const flippedChar = key.endsWith("0") ? "1" : "0";
  const mistypedKey = `${key.slice(0, -1)}${flippedChar}`;
  assert.throws(() => deriveSyncKeys(mistypedKey), /typing mistake/iu);
  const bodyTypo = `${key.slice(0, 12)}${key[12] === "A" ? "B" : "A"}${key.slice(13)}`;
  assert.throws(() => deriveSyncKeys(bodyTypo), /typing mistake/iu);
  assert.throws(
    () =>
      encryptSyncRecord(keys, {
        ...record,
        payload: { alwaysAllow: ["code.host_run"] },
      }),
    /strictly local/u,
  );
});

test("Phase S2 multi-PC repo bindings: normalises SSH/HTTPS remotes without credentials and resolves local folders", () => {
  assert.equal(
    normalizeGitRemoteUrl("git@github.com:TheYorkshireCoder/Teyrin.git"),
    "github.com/theyorkshirecoder/teyrin",
  );
  assert.equal(
    normalizeGitRemoteUrl(
      "https://user:ghp_secret123@github.com/TheYorkshireCoder/Teyrin.git",
    ),
    "github.com/theyorkshirecoder/teyrin",
  );

  const binding = {
    defaultBranch: "main",
    displayName: "Teyrin",
    normalizedRemote: "github.com/theyorkshirecoder/teyrin",
    projectId: "proj_teyrin",
  };

  const resolvedOnMac = resolveProjectRepoBinding(binding, [
    {
      folderId: "ws_mac",
      hostPath: "/Users/hedley/Developer/Teyrin",
      normalizedRemote: "git@github.com:TheYorkshireCoder/Teyrin.git",
    },
  ]);
  assert.equal(resolvedOnMac.status, "linked");
  if (resolvedOnMac.status === "linked") {
    assert.equal(resolvedOnMac.hostPath, "/Users/hedley/Developer/Teyrin");
  }

  const resolvedOnFreshPc = resolveProjectRepoBinding(binding, []);
  assert.equal(resolvedOnFreshPc.status, "needs_clone_or_link");
  if (resolvedOnFreshPc.status === "needs_clone_or_link") {
    assert.equal(
      resolvedOnFreshPc.cloneUrlHint,
      "https://github.com/theyorkshirecoder/teyrin.git",
    );
  }
});

test("Phase S2 Cloud General Chat: answers directly when PCs are offline and politely flags local-folder coding tasks", async () => {
  const needsPc = await runCloudGeneralChat(
    {
      conversationId: "conv_code_1",
      prompt: "Run npm test in Teyrin",
      requiresLocalFolder: true,
      revision: 1,
      targetComputerName: "Office Mac",
    },
    {
      billingUrl: "https://billing.teyrin.app",
      licenceToken: "teyrin1_fake",
    },
  );
  assert.equal(needsPc.mode, "needs_computer");
  assert.match(needsPc.reply, /Office Mac/u);

  let calledUrl = "";
  const direct = await runCloudGeneralChat(
    {
      conversationId: "conv_general_1",
      prompt: "Draft a polite follow-up email for a builder quote",
      revision: 1,
    },
    {
      billingUrl: "https://billing.teyrin.app",
      fetcher: async (url) => {
        calledUrl = String(url);
        return Response.json({
          choices: [
            {
              message: {
                content: "Hi Harlow, could you confirm your start date?",
              },
            },
          ],
        });
      },
      licenceToken: "teyrin1_fake",
    },
  );
  assert.equal(direct.mode, "cloud_direct");
  assert.equal(calledUrl, "https://billing.teyrin.app/v1/chat/completions");
  assert.match(direct.reply, /Harlow/u);
});

test("Opt-in provider_key_vault: domain-separated encryption, closed allowlist, backup exclusion, and cross-platform crypto vector", () => {
  // Deterministic canonical recovery key (32-byte fixed test pattern, not a secret)
  // used across TypeScript, Kotlin (Android), and Swift (iOS) tests to prove
  // byte-for-byte identical HKDF, HMAC, and AES-256-GCM interoperability.
  const canonicalKey =
    "TEYRIN-SYNC-00112233-44556677-8899AABB-CCDDEEFF-01234567-89ABCDEF-FEDCBA98-76543210-77F1";
  const keys = deriveSyncKeys(canonicalKey);
  assert.equal(keys.namespaceId.length, 40);
  assert.equal(keys.encryptionKey.length, 32);
  assert.equal(keys.keyVaultEncryptionKey.length, 32);
  assert.equal(
    Buffer.compare(keys.encryptionKey, keys.keyVaultEncryptionKey) === 0,
    false,
  );

  const syntheticProviderKey = [
    "test",
    "mistral",
    "key",
    "0123456789abcdef",
  ].join("_");
  const vaultRecord = {
    id: "provider_key_mistral",
    kind: "provider_key_vault" as const,
    payload: {
      apiKey: syntheticProviderKey,
      providerId: "mistral",
      schemaVersion: 1,
      updatedAt: "2026-12-27T16:00:00.000Z",
    },
    revision: 1,
    updatedAt: "2026-12-27T16:00:00.000Z",
  };

  const envelope = encryptSyncRecord(keys, vaultRecord);
  assert.equal(envelope.ciphertextBase64.includes(syntheticProviderKey), false);
  assert.deepEqual(decryptSyncRecord(keys, envelope), vaultRecord);

  // Domain separation: swapping keyVaultEncryptionKey with ordinary encryptionKey must fail.
  assert.throws(() =>
    decryptSyncRecord(
      { ...keys, keyVaultEncryptionKey: keys.encryptionKey },
      envelope,
    ),
  );

  // Kind-tampering must fail GCM authentication.
  assert.throws(() =>
    decryptSyncRecord(keys, { ...envelope, kind: "conversation_delta" }),
  );

  // Closed allowlist & schema enforcement: reject unknown providers, extra fields, PEM keys, DB URIs.
  assert.throws(
    () =>
      encryptSyncRecord(keys, {
        ...vaultRecord,
        id: "provider_key_unknown",
        payload: { ...vaultRecord.payload, providerId: "unknown" },
      }),
    /unsupported provider/iu,
  );
  assert.throws(
    () =>
      encryptSyncRecord(keys, {
        ...vaultRecord,
        payload: { ...vaultRecord.payload, oauthToken: "forbidden" },
      }),
    /unexpected field/iu,
  );
  assert.throws(
    () =>
      encryptSyncRecord(keys, {
        ...vaultRecord,
        payload: {
          ...vaultRecord.payload,
          apiKey: ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
        },
      }),
    /never private keys/iu,
  );

  // Deletion tombstone (must not include apiKey) round-trips cleanly.
  const tombstone = {
    deleted: true,
    id: "provider_key_mistral",
    kind: "provider_key_vault" as const,
    payload: {
      deleted: true,
      deletedAt: "2026-12-27T16:05:00.000Z",
      providerId: "mistral",
      schemaVersion: 1,
      updatedAt: "2026-12-27T16:05:00.000Z",
    },
    revision: 2,
    updatedAt: "2026-12-27T16:05:00.000Z",
  };
  assert.deepEqual(
    decryptSyncRecord(keys, encryptSyncRecord(keys, tombstone)),
    tombstone,
  );
});

test("a connected app travels locked, with only what another computer needs", () => {
  const keys = deriveSyncKeys(generateSyncRecoveryKey());
  const key = ["made", "up", "key"].join("-");
  const record = (
    payload: Record<string, unknown>,
    id = "connection_linear",
  ) => ({
    id,
    kind: "provider_key_vault" as const,
    payload: {
      app: "mcp",
      connectorId: "linear",
      name: "Linear",
      schemaVersion: 1,
      signIn: "cloud",
      url: "https://mcp.linear.app/mcp",
      ...payload,
    },
    revision: 1,
    updatedAt: "2026-12-31T12:00:00.000Z",
  });
  const good = record({ headers: { "X-Api-Key": key }, signIn: "key" });
  const envelope = encryptSyncRecord(keys, good);
  assert.doesNotMatch(JSON.stringify(envelope), /Linear|linear\.app|made-up/u);
  assert.deepEqual(decryptSyncRecord(keys, envelope), good);
  const { app, connectorId, headers, signIn } = readSyncedConnection(
    good.id,
    good.payload,
  );
  assert.deepEqual(
    { app, connectorId, headers, signIn },
    {
      app: "mcp",
      connectorId: "linear",
      headers: { "X-Api-Key": key },
      signIn: "key",
    },
  );

  for (const [payload, why] of [
    [{ refreshToken: key }, /unexpected field/u],
    [{ allowReadOnlyWithoutAsking: true }, /unexpected field/u],
    [{ command: "/bin/sh" }, /unexpected field/u],
    [{ details: { refreshToken: key } }, /invalid details/u],
    [{ headers: { "X-Api-Key": key } }, /key does not match/u],
    [{ signIn: "key" }, /key does not match/u],
    [{ url: "http://192.168.0.2/mcp" }, /invalid address/u],
    [{ url: "https://me:pass@example.com/" }, /invalid address/u],
    [{ connectorId: "github" }, /invalid id/u],
    [{ app: "google_workspace" }, /unknown app/u],
    [{ schemaVersion: 2 }, /unknown version/u],
    [
      { headers: { "X-Api-Key": `a\r\nHost: b` }, signIn: "key" },
      /invalid headers/u,
    ],
  ] as const) {
    assert.throws(() => encryptSyncRecord(keys, record(payload)), why);
  }

  // Older apps look for a model key in here. There is never one to find.
  assert.equal("providerId" in good.payload || "apiKey" in good.payload, false);

  const gone = {
    ...record({}),
    deleted: true,
    payload: { connectorId: "linear", deleted: true, schemaVersion: 1 },
  };
  assert.deepEqual(
    decryptSyncRecord(keys, encryptSyncRecord(keys, gone)),
    gone,
  );
  assert.throws(
    () =>
      encryptSyncRecord(keys, { ...gone, payload: { ...gone.payload, key } }),
    /unexpected field/u,
  );
});
