import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface VaultBackupCreateInputV1 {
  readonly appVersion?: string;
  readonly dataDir: string;
  readonly includeSecrets?: boolean;
  readonly outputPath: string;
  readonly passphrase: string;
}

export interface VaultBackupCreateResultV1 {
  readonly createdAt: string;
  readonly fileCount: number;
  readonly outputPath: string;
  readonly totalBytes: number;
}

export interface VaultBackupFileSummaryV1 {
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface VaultBackupInspectInputV1 {
  readonly inputPath: string;
  readonly passphrase: string;
}

export interface VaultBackupInspectResultV1 {
  readonly appVersion: string;
  readonly createdAt: string;
  readonly fileCount: number;
  readonly files: readonly VaultBackupFileSummaryV1[];
  readonly totalBytes: number;
  readonly valid: true;
}

export interface VaultBackupRestoreInputV1 {
  readonly dataDir: string;
  readonly inputPath: string;
  readonly passphrase: string;
}

export interface VaultBackupRestoreResultV1 {
  readonly restoredCount: number;
  readonly safetyBackupDir: string;
}

export class VaultBackupError extends Error {
  constructor(
    message: string,
    readonly code:
      | "decryption_failed"
      | "invalid_archive"
      | "invalid_passphrase"
      | "invalid_path"
      | "manifest_mismatch"
      | "size_limit_exceeded",
  ) {
    super(message);
    this.name = "VaultBackupError";
  }
}

interface BackupFileEntryV1 {
  readonly contentBase64: string;
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

interface BackupBundlePayloadV1 {
  readonly appVersion: string;
  readonly createdAt: string;
  readonly files: readonly BackupFileEntryV1[];
  readonly includeSecrets: boolean;
  readonly manifestSha256: string;
  readonly version: 1;
}

interface EncryptedBackupEnvelopeV1 {
  readonly authTagBase64: string;
  readonly cipher: "aes-256-gcm";
  readonly ciphertextBase64: string;
  readonly ivBase64: string;
  readonly kdf: "scrypt";
  readonly kdfParams: {
    readonly N: number;
    readonly keyLen: number;
    readonly p: number;
    readonly r: number;
  };
  readonly magic: "TEYRIN_VAULT_BACKUP_V1";
  readonly saltBase64: string;
  readonly version: 1;
}

const BACKUP_MAGIC = "TEYRIN_VAULT_BACKUP_V1" as const;
const MIN_PASSPHRASE_LENGTH = 8;
const MAX_TOTAL_BACKUP_BYTES = 256 * 1024 * 1024;
const MAX_FILE_COUNT = 10_000;
const SAFETY_BACKUP_DIR_NAME = ".teyrin-restore-backups";
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LEN = 32;

const ALWAYS_SKIPPED_DIRS = new Set([
  SAFETY_BACKUP_DIR_NAME,
  ".git",
  "node_modules",
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "Crashpad",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertPassphrase(passphrase: string): void {
  if (
    typeof passphrase !== "string" ||
    passphrase.length < MIN_PASSPHRASE_LENGTH
  ) {
    throw new VaultBackupError(
      `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`,
      "invalid_passphrase",
    );
  }
}

/**
 * Returns true if a relative path inside Teyrin's data directory belongs to
 * secret-broker / encrypted credential storage that must be excluded unless
 * `includeSecrets: true` is explicitly requested.
 */
export function isSecretBrokerPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/gu, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  for (const segment of segments) {
    if (
      segment === "secret-broker" ||
      segment.startsWith("secret-broker.") ||
      segment.startsWith("secret-broker-") ||
      segment.includes("secret-broker") ||
      segment === "secrets.v1.enc" ||
      segment === "microsoft-secrets.v1.enc" ||
      segment === "personal-mail-accounts.v1.enc" ||
      segment === "personal-calendars.v1.enc" ||
      segment === "deploy-credentials.v1.enc" ||
      segment === ".env" ||
      segment.startsWith(".env.") ||
      segment.endsWith(".key") ||
      segment.endsWith(".pem")
    ) {
      return true;
    }
  }
  return false;
}

function assertSafeRelativeArchivePath(relativePath: string): string {
  if (typeof relativePath !== "string" || !relativePath.trim()) {
    throw new VaultBackupError(
      "Backup archive contains an empty file path.",
      "invalid_path",
    );
  }
  if (
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    /^[A-Za-z]:/u.test(relativePath) ||
    isAbsolute(relativePath)
  ) {
    throw new VaultBackupError(
      `Refusing unsafe archive path: ${relativePath}`,
      "invalid_path",
    );
  }
  const segments = relativePath.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    throw new VaultBackupError(
      `Refusing archive path with traversal segments: ${relativePath}`,
      "invalid_path",
    );
  }
  return relativePath;
}

function isContainedWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  if (rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../")) {
    return false;
  }
  return true;
}

function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function computeManifestSha256(
  files: readonly {
    readonly relativePath: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  }[],
): string {
  const canonical = files
    .map((file) => `${file.relativePath}\0${file.sizeBytes}\0${file.sha256}`)
    .join("\n");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function collectVaultFiles(
  dataDir: string,
  includeSecrets: boolean,
  outputPathResolved: string,
): { readonly entries: BackupFileEntryV1[]; readonly totalBytes: number } {
  const canonicalRoot = realpathSync(resolve(dataDir));
  const rootStats = statSync(canonicalRoot);
  if (!rootStats.isDirectory()) {
    throw new VaultBackupError(
      "dataDir must be an existing directory.",
      "invalid_path",
    );
  }

  const entries: BackupFileEntryV1[] = [];
  let totalBytes = 0;

  function walk(currentDir: string): void {
    const dirEntries = readdirSync(currentDir, { withFileTypes: true });
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(currentDir, entry.name);
      if (fullPath.toLowerCase() === outputPathResolved.toLowerCase()) {
        continue;
      }

      const relPath = relative(canonicalRoot, fullPath).replace(/\\/gu, "/");
      if (entry.isDirectory()) {
        if (ALWAYS_SKIPPED_DIRS.has(entry.name)) continue;
        if (!includeSecrets && isSecretBrokerPath(relPath)) continue;
        walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      if (
        entry.name.endsWith(".tmp") ||
        entry.name.endsWith(".lock") ||
        entry.name.endsWith(".teyrin-backup")
      ) {
        continue;
      }
      if (!includeSecrets && isSecretBrokerPath(relPath)) {
        continue;
      }

      if (entries.length >= MAX_FILE_COUNT) {
        throw new VaultBackupError(
          `Backup exceeds maximum file count (${MAX_FILE_COUNT}).`,
          "size_limit_exceeded",
        );
      }

      const content = readFileSync(fullPath);
      totalBytes += content.byteLength;
      if (totalBytes > MAX_TOTAL_BACKUP_BYTES) {
        throw new VaultBackupError(
          `Backup exceeds maximum total size (${MAX_TOTAL_BACKUP_BYTES} bytes).`,
          "size_limit_exceeded",
        );
      }

      entries.push({
        contentBase64: content.toString("base64"),
        relativePath: assertSafeRelativeArchivePath(relPath),
        sha256: sha256Buffer(content),
        sizeBytes: content.byteLength,
      });
    }
  }

  walk(canonicalRoot);
  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { entries, totalBytes };
}

/**
 * Packs Teyrin's local vault files into a SHA-256 verified, AES-256-GCM
 * encrypted `.teyrin-backup` archive using scrypt key derivation.
 * Excludes secret-broker API key files unless `includeSecrets: true`.
 */
export function createEncryptedBackup(
  input: VaultBackupCreateInputV1,
): VaultBackupCreateResultV1 {
  assertPassphrase(input.passphrase);
  if (!input.outputPath || !input.outputPath.trim()) {
    throw new VaultBackupError("outputPath is required.", "invalid_path");
  }

  const outputPath = resolve(input.outputPath);
  const includeSecrets = input.includeSecrets === true;
  const { entries, totalBytes } = collectVaultFiles(
    input.dataDir,
    includeSecrets,
    outputPath,
  );

  const createdAt = new Date().toISOString();
  const payload: BackupBundlePayloadV1 = {
    appVersion: input.appVersion?.trim() || "0.0.0",
    createdAt,
    files: entries,
    includeSecrets,
    manifestSha256: computeManifestSha256(entries),
    version: 1,
  };

  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = scryptSync(input.passphrase, salt, SCRYPT_KEY_LEN, {
    N: SCRYPT_N,
    p: SCRYPT_P,
    r: SCRYPT_R,
  });

  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const envelope: EncryptedBackupEnvelopeV1 = {
    authTagBase64: authTag.toString("base64"),
    cipher: "aes-256-gcm",
    ciphertextBase64: ciphertext.toString("base64"),
    ivBase64: iv.toString("base64"),
    kdf: "scrypt",
    kdfParams: {
      N: SCRYPT_N,
      keyLen: SCRYPT_KEY_LEN,
      p: SCRYPT_P,
      r: SCRYPT_R,
    },
    magic: BACKUP_MAGIC,
    saltBase64: salt.toString("base64"),
    version: 1,
  };

  const outDir = dirname(outputPath);
  mkdirSync(outDir, { recursive: true });
  const tempPath = join(
    outDir,
    `.teyrin-backup-${randomUUID().slice(0, 12)}.tmp`,
  );
  writeFileSync(tempPath, JSON.stringify(envelope), {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    renameSync(tempPath, outputPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw error;
  }

  return {
    createdAt,
    fileCount: entries.length,
    outputPath,
    totalBytes,
  };
}

function decryptAndVerifyBackup(
  inputPath: string,
  passphrase: string,
): BackupBundlePayloadV1 {
  assertPassphrase(passphrase);
  if (!inputPath || !existsSync(inputPath)) {
    throw new VaultBackupError(
      `Backup file not found: ${inputPath}`,
      "invalid_archive",
    );
  }

  let parsedEnvelope: unknown;
  try {
    parsedEnvelope = JSON.parse(readFileSync(inputPath, "utf8"));
  } catch {
    throw new VaultBackupError(
      "Backup file is not a valid Teyrin backup archive.",
      "invalid_archive",
    );
  }

  if (
    !isRecord(parsedEnvelope) ||
    parsedEnvelope.magic !== BACKUP_MAGIC ||
    parsedEnvelope.version !== 1 ||
    parsedEnvelope.cipher !== "aes-256-gcm" ||
    parsedEnvelope.kdf !== "scrypt" ||
    !isRecord(parsedEnvelope.kdfParams) ||
    typeof parsedEnvelope.saltBase64 !== "string" ||
    typeof parsedEnvelope.ivBase64 !== "string" ||
    typeof parsedEnvelope.authTagBase64 !== "string" ||
    typeof parsedEnvelope.ciphertextBase64 !== "string"
  ) {
    throw new VaultBackupError(
      "Backup archive header is invalid or unsupported.",
      "invalid_archive",
    );
  }

  const N = Number(parsedEnvelope.kdfParams.N);
  const r = Number(parsedEnvelope.kdfParams.r);
  const p = Number(parsedEnvelope.kdfParams.p);
  const keyLen = Number(parsedEnvelope.kdfParams.keyLen);
  if (
    !Number.isSafeInteger(N) ||
    N < 1024 ||
    N > 131_072 ||
    !Number.isSafeInteger(r) ||
    r < 1 ||
    r > 32 ||
    !Number.isSafeInteger(p) ||
    p < 1 ||
    p > 8 ||
    keyLen !== 32
  ) {
    throw new VaultBackupError(
      "Backup archive KDF parameters are invalid.",
      "invalid_archive",
    );
  }

  const salt = Buffer.from(parsedEnvelope.saltBase64, "base64");
  const iv = Buffer.from(parsedEnvelope.ivBase64, "base64");
  const authTag = Buffer.from(parsedEnvelope.authTagBase64, "base64");
  const ciphertext = Buffer.from(parsedEnvelope.ciphertextBase64, "base64");

  const key = scryptSync(passphrase, salt, keyLen, { N, p, r });
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new VaultBackupError(
      "Backup could not be decrypted. Check your passphrase or archive integrity.",
      "decryption_failed",
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw new VaultBackupError(
      "Decrypted backup payload is corrupted.",
      "invalid_archive",
    );
  }

  if (
    !isRecord(payload) ||
    payload.version !== 1 ||
    typeof payload.createdAt !== "string" ||
    typeof payload.appVersion !== "string" ||
    typeof payload.manifestSha256 !== "string" ||
    !Array.isArray(payload.files)
  ) {
    throw new VaultBackupError(
      "Decrypted backup payload structure is invalid.",
      "invalid_archive",
    );
  }

  const verifiedFiles: BackupFileEntryV1[] = [];
  for (const rawFile of payload.files) {
    if (
      !isRecord(rawFile) ||
      typeof rawFile.relativePath !== "string" ||
      typeof rawFile.sha256 !== "string" ||
      typeof rawFile.sizeBytes !== "number" ||
      typeof rawFile.contentBase64 !== "string"
    ) {
      throw new VaultBackupError(
        "Backup archive contains a malformed file entry.",
        "invalid_archive",
      );
    }
    const safeRel = assertSafeRelativeArchivePath(rawFile.relativePath);
    const decoded = Buffer.from(rawFile.contentBase64, "base64");
    if (decoded.byteLength !== rawFile.sizeBytes) {
      throw new VaultBackupError(
        `File size mismatch for ${safeRel}.`,
        "manifest_mismatch",
      );
    }
    const actualSha = sha256Buffer(decoded);
    if (actualSha !== rawFile.sha256) {
      throw new VaultBackupError(
        `SHA-256 checksum mismatch for ${safeRel}.`,
        "manifest_mismatch",
      );
    }
    verifiedFiles.push({
      contentBase64: rawFile.contentBase64,
      relativePath: safeRel,
      sha256: actualSha,
      sizeBytes: decoded.byteLength,
    });
  }

  const actualManifestSha = computeManifestSha256(verifiedFiles);
  if (actualManifestSha !== payload.manifestSha256) {
    throw new VaultBackupError(
      "Backup manifest SHA-256 verification failed.",
      "manifest_mismatch",
    );
  }

  return {
    appVersion: payload.appVersion,
    createdAt: payload.createdAt,
    files: verifiedFiles,
    includeSecrets: payload.includeSecrets === true,
    manifestSha256: actualManifestSha,
    version: 1,
  };
}

/**
 * Decrypts and verifies a `.teyrin-backup` archive's GCM authentication tag
 * and SHA-256 manifest without writing anything to disk.
 */
export function inspectEncryptedBackup(
  input: VaultBackupInspectInputV1,
): VaultBackupInspectResultV1 {
  const payload = decryptAndVerifyBackup(input.inputPath, input.passphrase);
  const files: VaultBackupFileSummaryV1[] = payload.files.map((file) => ({
    relativePath: file.relativePath,
    sha256: file.sha256,
    sizeBytes: file.sizeBytes,
  }));
  const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  return {
    appVersion: payload.appVersion,
    createdAt: payload.createdAt,
    fileCount: files.length,
    files,
    totalBytes,
    valid: true,
  };
}

/**
 * Verifies an encrypted backup archive, creates a timestamped safety backup
 * of existing files in `dataDir`, and restores all verified files cleanly.
 */
export function restoreEncryptedBackup(
  input: VaultBackupRestoreInputV1,
): VaultBackupRestoreResultV1 {
  const payload = decryptAndVerifyBackup(input.inputPath, input.passphrase);

  const resolvedDataDir = resolve(input.dataDir);
  mkdirSync(resolvedDataDir, { recursive: true });
  const canonicalDataDir = realpathSync(resolvedDataDir);

  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/gu, "-")
    .slice(0, 19);
  const safetyBackupDir = join(
    canonicalDataDir,
    SAFETY_BACKUP_DIR_NAME,
    `pre-restore-${timestamp}-${randomUUID().slice(0, 6)}`,
  );
  mkdirSync(safetyBackupDir, { recursive: true });

  // Copy existing files in dataDir (excluding previous safety backups) into safetyBackupDir.
  backupExistingFiles(canonicalDataDir, safetyBackupDir);

  let restoredCount = 0;
  for (const file of payload.files) {
    const safeRel = assertSafeRelativeArchivePath(file.relativePath);
    const targetPath = resolve(canonicalDataDir, ...safeRel.split("/"));
    if (!isContainedWithinRoot(canonicalDataDir, targetPath)) {
      throw new VaultBackupError(
        `Refusing to restore file outside dataDir: ${safeRel}`,
        "invalid_path",
      );
    }

    const parentDir = dirname(targetPath);
    mkdirSync(parentDir, { recursive: true });
    const canonicalParent = realpathSync(parentDir);
    if (!isContainedWithinRoot(canonicalDataDir, canonicalParent)) {
      throw new VaultBackupError(
        `Refusing to restore into symlinked directory outside dataDir: ${safeRel}`,
        "invalid_path",
      );
    }

    const decoded = Buffer.from(file.contentBase64, "base64");
    const tempPath = join(
      canonicalParent,
      `.restore-${randomUUID().slice(0, 12)}.tmp`,
    );
    writeFileSync(tempPath, decoded, { mode: 0o600 });
    try {
      renameSync(tempPath, targetPath);
    } catch (error) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
    restoredCount += 1;
  }

  return {
    restoredCount,
    safetyBackupDir,
  };
}

function backupExistingFiles(sourceRoot: string, destRoot: string): void {
  function walk(currentDir: string): void {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (currentDir === sourceRoot && ALWAYS_SKIPPED_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      const relPath = relative(sourceRoot, fullPath);
      const destPath = join(destRoot, relPath);
      if (entry.isDirectory()) {
        mkdirSync(destPath, { recursive: true });
        walk(fullPath);
      } else if (entry.isFile()) {
        const info = lstatSync(fullPath);
        if (!info.isFile()) continue;
        mkdirSync(dirname(destPath), { recursive: true });
        copyFileSync(fullPath, destPath);
      }
    }
  }
  walk(sourceRoot);
}
