import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { FounderRuntimeEncryption } from "./founder-runtime-types.js";

/** Main-process storage for orchestration state. Existing v1 JSON files are
 * replaced atomically on the first successful read with the OS key available. */
export class EncryptedOrchestrationPersistence<T> {
  constructor(
    private readonly filePath: string,
    private readonly collection: "intents" | "runs",
    private readonly encryption: FounderRuntimeEncryption,
    private readonly stateVersion: string | number = 1,
  ) {}

  async load(): Promise<T | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const persisted = parseRecord(raw);
    if ("ciphertext" in persisted) {
      if (
        persisted["format"] !== "teyrin-orchestration-encrypted" ||
        persisted["version"] !== 1 ||
        persisted["collection"] !== this.collection ||
        typeof persisted["ciphertext"] !== "string" ||
        persisted["ciphertext"].length === 0
      ) {
        throw new Error("Unrecognised encrypted orchestration record.");
      }
      this.assertKeyAvailable();
      const plaintext = this.encryption.decryptString(
        Buffer.from(persisted["ciphertext"], "base64"),
      );
      return this.readState(parseRecord(plaintext));
    }
    const legacy = this.readState(persisted);
    await this.save(legacy);
    return legacy;
  }

  async save(state: T): Promise<void> {
    this.assertKeyAvailable();
    const envelope = {
      format: "teyrin-orchestration-encrypted",
      version: 1,
      collection: this.collection,
      ciphertext: this.encryption
        .encryptString(JSON.stringify(state))
        .toString("base64"),
    };
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(envelope), "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private readState(record: Record<string, unknown>): T {
    if (
      record["version"] !== this.stateVersion ||
      !Array.isArray(record[this.collection])
    ) {
      throw new Error(
        "Unrecognised orchestration state version or collection.",
      );
    }
    return record as T;
  }

  private assertKeyAvailable(): void {
    if (!this.encryption.isEncryptionAvailable()) {
      throw new Error(
        "OS encryption is unavailable for saved orchestration state.",
      );
    }
  }
}

function parseRecord(raw: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Saved orchestration state is not valid JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Saved orchestration state has an unexpected format.");
  }
  return value as Record<string, unknown>;
}
