import assert from "node:assert/strict";
import test from "node:test";

import {
  decryptSyncRecord,
  deriveSyncKeys,
  encryptSyncRecord,
  generateSyncRecoveryKey,
  normalizeGitRemoteUrl,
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
