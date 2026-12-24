import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  readMicrosoftState,
  writeMicrosoftState,
  type MicrosoftRuntimeState,
  type MicrosoftStateCipher,
} from "../src/main/microsoft-state.js";

const scope = {
  tenantId: "local_tenant",
  userId: "founder",
  workspaceId: "founder_workspace",
};
const configuration = {
  clientId: "aebb4ecb-bfd0-475b-bf96-cb3f31c2aa2b",
  tenantId: "94f04bd5-b345-4c11-83f0-583fff0c5628",
};

test("round-trips secret-free Microsoft state without cleartext identifiers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-ms-state-"));
  const path = join(directory, "microsoft-state.enc");
  const state: MicrosoftRuntimeState = {
    configuration,
    connections: [connection()],
    evidence: {
      baselines: [
        {
          recordCount: 0,
          recordsHash:
            "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
          rootKey: "conn_ms_founder:inbox_1",
          syncedAt: "2026-08-11T12:00:00.000Z",
        },
      ],
      records: [],
      roots: [
        {
          cursor: {
            connectionId: "conn_ms_founder",
            cursor:
              "https://graph.microsoft.com/v1.0/me/mailFolders/inbox_1/messages/delta?$deltatoken=opaque",
            rootProviderObjectId: "inbox_1",
            scope,
            updatedAt: "2026-08-11T12:00:00.000Z",
          },
          descriptor: {
            connectionId: "conn_ms_founder",
            kind: "microsoft_outlook",
            name: "Inbox",
            providerObjectId: "inbox_1",
            scope,
          },
          selected: true,
        },
      ],
      tombstones: [],
      version: 3,
    },
    version: 1,
  };

  await writeMicrosoftState(path, state, reversibleCipher, scope);
  const raw = await readFile(path, "utf8");
  assert.doesNotMatch(raw, /aebb4ecb|94f04bd5|conn_ms_founder|deltatoken/);
  assert.deepEqual(
    await readMicrosoftState(path, reversibleCipher, scope),
    state,
  );
});

test("fails closed when secure storage is unavailable", async () => {
  const unavailable: MicrosoftStateCipher = {
    ...reversibleCipher,
    isEncryptionAvailable: () => false,
  };
  await assert.rejects(
    readMicrosoftState("missing", unavailable, scope),
    /secure storage is unavailable/i,
  );
  await assert.rejects(
    writeMicrosoftState(
      "missing",
      { connections: [], version: 1 },
      unavailable,
      scope,
    ),
    /secure storage is unavailable/i,
  );
});

test("migrates encrypted version-one evidence roots on read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-ms-state-"));
  const path = join(directory, "microsoft-state.enc");
  const legacy = {
    configuration,
    connections: [connection()],
    evidence: {
      roots: [
        {
          descriptor: {
            connectionId: "conn_ms_founder",
            kind: "microsoft_outlook",
            name: "Inbox",
            providerObjectId: "inbox_1",
            scope,
          },
          selected: false,
        },
      ],
      version: 1,
    },
    version: 1,
  };
  const ciphertext = reversibleCipher
    .encryptString(JSON.stringify(legacy))
    .toString("base64");
  await writeFile(path, JSON.stringify({ ciphertext, version: 1 }), "utf8");

  const restored = await readMicrosoftState(path, reversibleCipher, scope);
  assert.equal(restored.evidence?.version, 3);
  assert.equal(
    restored.evidence?.roots[0]?.descriptor.kind,
    "microsoft_outlook",
  );
});

test("rejects unexpected token-like fields in encrypted connection state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "teyrin-ms-state-"));
  const path = join(directory, "microsoft-state.enc");
  const tampered = {
    configuration,
    connections: [{ ...connection(), refreshToken: "must-not-load" }],
    version: 1,
  };
  const ciphertext = reversibleCipher
    .encryptString(JSON.stringify(tampered))
    .toString("base64");
  await writeFile(path, JSON.stringify({ ciphertext, version: 1 }), "utf8");
  await assert.rejects(
    readMicrosoftState(path, reversibleCipher, scope),
    /Invalid Microsoft state/,
  );
});

test("round-trips multi-tenant common, consumers, and organizations tenantIds in encrypted Microsoft state", async () => {
  for (const tenantId of ["common", "consumers", "organizations"] as const) {
    const directory = await mkdtemp(join(tmpdir(), `teyrin-ms-${tenantId}-`));
    const path = join(directory, "microsoft-state.enc");
    const state: MicrosoftRuntimeState = {
      configuration: {
        clientId: "aebb4ecb-bfd0-475b-bf96-cb3f31c2aa2b",
        tenantId,
      },
      connections: [],
      version: 1,
    };
    await writeMicrosoftState(path, state, reversibleCipher, scope);
    const raw = await readFile(path, "utf8");
    assert.doesNotMatch(raw, new RegExp(`aebb4ecb|${tenantId}`, "u"));
    assert.deepEqual(
      await readMicrosoftState(path, reversibleCipher, scope),
      state,
    );
  }
});

const reversibleCipher: MicrosoftStateCipher = {
  decryptString: (value) =>
    Buffer.from(value.toString("utf8"), "base64").toString("utf8"),
  encryptString: (value) => Buffer.from(Buffer.from(value).toString("base64")),
  isEncryptionAvailable: () => true,
};

function connection() {
  return {
    capabilities: ["identity", "mail", "files"] as const,
    connectedAt: "2026-08-11T12:00:00.000Z",
    displayName: "Founder",
    externalTenantId: "external_tenant_1",
    externalUserId: "external_user_1",
    grantedScopes: ["Files.Read", "Mail.Read", "User.Read"],
    id: "conn_ms_founder",
    provider: "microsoft" as const,
    scope,
    status: "connected" as const,
    userPrincipalName: "founder@example.com",
  };
}
