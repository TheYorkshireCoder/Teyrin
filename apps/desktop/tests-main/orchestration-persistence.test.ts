import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EncryptedOrchestrationPersistence } from "../src/main/orchestration-persistence.js";

test("checkpoint and write-ahead migrations preserve records and fail closed without their key", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-encrypted-orchestration-"));
  const key = randomBytes(32);
  let keyAvailable = false;
  const encryption = {
    isEncryptionAvailable: () => keyAvailable,
    encryptString(plaintext: string) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      return Buffer.concat([
        nonce,
        cipher.update(plaintext, "utf8"),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
    },
    decryptString(bytes: Buffer) {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        bytes.subarray(0, 12),
      );
      decipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([
        decipher.update(bytes.subarray(12, -16)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
  try {
    for (const collection of ["runs", "intents"] as const) {
      const filePath = join(root, collection);
      const legacy = {
        version: 1,
        [collection]: [{ id: "checkpoint", description: "internal work" }],
      };
      const state = new EncryptedOrchestrationPersistence(
        filePath,
        collection,
        encryption,
      );
      keyAvailable = false;
      await writeFile(filePath, JSON.stringify(legacy));
      await assert.rejects(state.load(), /OS encryption is unavailable/u);
      assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), legacy);

      keyAvailable = true;
      assert.deepEqual(await state.load(), legacy);
      const encrypted = await readFile(filePath, "utf8");
      assert.doesNotMatch(encrypted, /internal work/u);
      assert.deepEqual(
        await new EncryptedOrchestrationPersistence(
          filePath,
          collection,
          encryption,
        ).load(),
        legacy,
      );
      keyAvailable = false;
      await assert.rejects(state.load(), /OS encryption is unavailable/u);
      assert.equal(await readFile(filePath, "utf8"), encrypted);
    }
    keyAvailable = true;
    const version = "parallel-campaign-state-v1";
    const parallel = {
      version,
      runs: [{ runId: "parallel", goal: "internal work" }],
    };
    const parallelPath = join(root, "parallel-runs");
    await new EncryptedOrchestrationPersistence(
      parallelPath,
      "runs",
      encryption,
      version,
    ).save(parallel);
    assert.doesNotMatch(await readFile(parallelPath, "utf8"), /internal work/u);
    assert.deepEqual(
      await new EncryptedOrchestrationPersistence(
        parallelPath,
        "runs",
        encryption,
        version,
      ).load(),
      parallel,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
