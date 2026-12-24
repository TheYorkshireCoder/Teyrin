import { execFile as nodeExecFile } from "node:child_process";
import { existsSync as nodeExistsSync } from "node:fs";
import { mkdtemp as nodeMkdtemp, rm as nodeRm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const defaultExecFile = promisify(nodeExecFile);
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

function readEnvValue(env, key) {
  const value = env?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function resolveCredentials(env) {
  const keychainProfile = readEnvValue(env, "APPLE_KEYCHAIN_PROFILE");
  if (keychainProfile) {
    return {
      args: ["--keychain-profile", keychainProfile],
      mode: "keychain-profile",
      secrets: [keychainProfile],
    };
  }

  const apiKey = readEnvValue(env, "APPLE_API_KEY");
  const apiKeyId = readEnvValue(env, "APPLE_API_KEY_ID");
  const apiIssuer = readEnvValue(env, "APPLE_API_ISSUER");
  if (apiKey || apiKeyId || apiIssuer) {
    const missing = [];
    if (!apiKey) missing.push("APPLE_API_KEY");
    if (!apiKeyId) missing.push("APPLE_API_KEY_ID");
    if (!apiIssuer) missing.push("APPLE_API_ISSUER");
    if (missing.length > 0) {
      throw new Error(
        `Apple notarisation is enabled (TEYRIN_NOTARIZE=1), but App Store Connect API key credentials are incomplete. Missing: ${missing.join(", ")}.`,
      );
    }
    return {
      args: ["--key", apiKey, "--key-id", apiKeyId, "--issuer", apiIssuer],
      mode: "api-key",
      secrets: [apiKey, apiKeyId, apiIssuer],
    };
  }

  const appleId = readEnvValue(env, "APPLE_ID");
  const appSpecificPassword = readEnvValue(env, "APPLE_APP_SPECIFIC_PASSWORD");
  const teamId = readEnvValue(env, "APPLE_TEAM_ID");
  if (appleId || appSpecificPassword || teamId) {
    const missing = [];
    if (!appleId) missing.push("APPLE_ID");
    if (!appSpecificPassword) missing.push("APPLE_APP_SPECIFIC_PASSWORD");
    if (!teamId) missing.push("APPLE_TEAM_ID");
    if (missing.length > 0) {
      throw new Error(
        `Apple notarisation is enabled (TEYRIN_NOTARIZE=1), but Apple ID credentials are incomplete. Missing: ${missing.join(", ")}.`,
      );
    }
    return {
      args: [
        "--apple-id",
        appleId,
        "--password",
        appSpecificPassword,
        "--team-id",
        teamId,
      ],
      mode: "apple-id",
      secrets: [appleId, appSpecificPassword, teamId],
    };
  }

  throw new Error(
    "Apple notarisation is enabled (TEYRIN_NOTARIZE=1), but no Apple credentials were provided. Set APPLE_KEYCHAIN_PROFILE, or APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER, or APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID.",
  );
}

function redactSecrets(text, secrets) {
  let output = String(text ?? "");
  for (const secret of secrets) {
    if (secret) output = output.replaceAll(secret, "[REDACTED]");
  }
  return output;
}

function resolveAppPath(context) {
  if (typeof context?.appPath === "string" && context.appPath.trim()) {
    return context.appPath;
  }
  const appOutDir = context?.appOutDir;
  if (typeof appOutDir !== "string" || !appOutDir.trim()) {
    throw new Error(
      "Apple notarisation failed: electron-builder did not provide an appOutDir.",
    );
  }
  const productFilename =
    context?.packager?.appInfo?.productFilename ?? "Teyrin";
  return join(appOutDir, `${productFilename}.app`);
}

function scrubErrorSecrets(error, secrets) {
  if (!error || typeof error !== "object") return;
  for (const field of ["message", "stack", "cmd", "stderr", "stdout"]) {
    if (typeof error[field] === "string") {
      error[field] = redactSecrets(error[field], secrets);
    }
  }
}

async function runStep(execFile, file, args, label, secrets) {
  try {
    return await execFile(file, args, { maxBuffer: MAX_BUFFER_BYTES });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const stderr =
      typeof error?.stderr === "string" &&
      error.stderr.trim() &&
      !rawMessage.includes(error.stderr.trim())
        ? ` (${error.stderr.trim()})`
        : "";
    scrubErrorSecrets(error, secrets);
    throw new Error(
      `Apple notarisation failed during ${label}: ${redactSecrets(`${rawMessage}${stderr}`, secrets)}`,
      { cause: error },
    );
  }
}

export async function notarizeMacApp(context, deps = {}) {
  const env = deps.env ?? process.env;
  if (env.TEYRIN_NOTARIZE !== "1") {
    return { notarized: false, reason: "opt-in-disabled" };
  }
  if (context?.electronPlatformName !== "darwin") {
    return { notarized: false, reason: "non-darwin" };
  }

  const execFile = deps.execFile ?? defaultExecFile;
  const existsSync = deps.existsSync ?? nodeExistsSync;
  const mkdtemp = deps.mkdtemp ?? nodeMkdtemp;
  const rm = deps.rm ?? nodeRm;
  const logger = deps.logger ?? console;

  const appPath = resolveAppPath(context);
  if (!existsSync(appPath)) {
    throw new Error(
      `Apple notarisation failed: signed app bundle not found at ${appPath}.`,
    );
  }

  const credentials = resolveCredentials(env);
  const tempDir = await mkdtemp(join(tmpdir(), "teyrin-notarize-"));
  const zipName = `${basename(appPath, ".app") || "Teyrin"}.zip`;
  const zipPath = join(tempDir, zipName);

  logger.log?.(
    `[notarize] Submitting ${basename(appPath)} to Apple notary service (${credentials.mode})...`,
  );

  try {
    await runStep(
      execFile,
      "/usr/bin/ditto",
      ["-c", "-k", "--keepParent", appPath, zipPath],
      "archive creation (ditto)",
      credentials.secrets,
    );
    await runStep(
      execFile,
      "/usr/bin/xcrun",
      ["notarytool", "submit", zipPath, ...credentials.args, "--wait"],
      "notary submission (xcrun notarytool)",
      credentials.secrets,
    );
    await runStep(
      execFile,
      "/usr/bin/xcrun",
      ["stapler", "staple", appPath],
      "ticket stapling (xcrun stapler staple)",
      credentials.secrets,
    );
    await runStep(
      execFile,
      "/usr/bin/xcrun",
      ["stapler", "validate", appPath],
      "ticket validation (xcrun stapler validate)",
      credentials.secrets,
    );
    await runStep(
      execFile,
      "/usr/sbin/spctl",
      ["--assess", "--type", "execute", "--verbose", appPath],
      "Gatekeeper assessment (spctl)",
      credentials.secrets,
    );
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }

  logger.log?.(`[notarize] Notarised and validated ${basename(appPath)}.`);
  return { appPath, mode: credentials.mode, notarized: true };
}

/**
 * Notarises the finished disk image too, so macOS can check the file people
 * download, not only the app inside it. Off unless TEYRIN_NOTARIZE=1.
 */
export async function notarizeMacDmgs(buildResult, deps = {}) {
  const env = deps.env ?? process.env;
  if (env.TEYRIN_NOTARIZE !== "1") return [];
  const images = (buildResult?.artifactPaths ?? []).filter((path) =>
    path.endsWith(".dmg"),
  );
  if (images.length === 0) return [];
  const execFile = deps.execFile ?? defaultExecFile;
  const logger = deps.logger ?? console;
  const { args, mode, secrets } = resolveCredentials(env);
  const xcrun = (label, ...rest) =>
    runStep(execFile, "/usr/bin/xcrun", rest, label, secrets);
  for (const image of images) {
    logger.log?.(`[notarize] Submitting ${basename(image)} (${mode})...`);
    await xcrun(
      "disk image submission",
      "notarytool",
      "submit",
      image,
      ...args,
      "--wait",
    );
    await xcrun("disk image stapling", "stapler", "staple", image);
    await xcrun("disk image validation", "stapler", "validate", image);
    await runStep(
      execFile,
      "/usr/sbin/spctl",
      [
        "--assess",
        "--type",
        "open",
        "--context",
        "context:primary-signature",
        "--verbose",
        image,
      ],
      "disk image Gatekeeper assessment",
      secrets,
    );
    logger.log?.(`[notarize] Notarised and validated ${basename(image)}.`);
  }
  return images;
}

export default async function afterSign(context) {
  await notarizeMacApp(context);
}
