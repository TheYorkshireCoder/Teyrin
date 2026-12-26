// Stamps each build with the commit it came from and when it was built, so
// Settings → About can tell whether a newer build is ready to install.
import { execFileSync } from "node:child_process";
import { createPublicKey } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
  try {
    return execFileSync("git", args, {
      cwd: desktopRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch {
    return "";
  }
}

/**
 * Where "Send feedback" goes in this build: a web page or an email address the
 * owner chose. Without one the button is left out, not pointed at nothing.
 */
export function feedbackUrl(env = process.env) {
  const value = env.TEYRIN_FEEDBACK_URL?.trim();
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "mailto:") {
    throw new Error("TEYRIN_FEEDBACK_URL must start with https: or mailto:.");
  }
  return url.href;
}

export function buildInfo(now = new Date()) {
  const feedback = feedbackUrl();
  const commit = git(["rev-parse", "--short=12", "HEAD"]);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]) !== "";
  return {
    schemaVersion: 1,
    builtAt: now.toISOString(),
    commit: /^[0-9a-f]{7,40}$/.test(commit) ? commit : "unknown",
    ...(branch && branch !== "HEAD" && /^[\w./-]{1,200}$/.test(branch)
      ? { branch }
      : {}),
    dirty,
    ...(feedback ? { feedbackUrl: feedback } : {}),
  };
}

/** A web address and the public half of the key that signs what it says. */
function signedService(env, urlName, keyName) {
  const address = env[urlName]?.trim();
  const keyFile = env[keyName]?.trim();
  if (!address && !keyFile) return undefined;
  if (!address || !keyFile) {
    throw new Error(`Set both ${urlName} and ${keyName}, or neither.`);
  }
  if (new URL(address).protocol !== "https:") {
    throw new Error(`${urlName} must use HTTPS.`);
  }
  const pem = readFileSync(keyFile, "utf8");
  if (pem.includes("PRIVATE KEY")) {
    throw new Error(`${keyName} holds a private key.`);
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`The key in ${keyName} must be Ed25519.`);
  }
  return {
    address,
    publicKeyPem: key.export({ format: "pem", type: "spki" }),
  };
}

/**
 * Where a released copy looks for updates. Both settings or neither: a
 * release that names a feed but can't check its signature must not be built.
 */
export function releaseChannel(env = process.env) {
  const service = signedService(
    env,
    "TEYRIN_UPDATE_FEED_URL",
    "TEYRIN_UPDATE_PUBLIC_KEY_FILE",
  );
  return service
    ? {
        schemaVersion: 1,
        feedUrl: service.address,
        publicKeyPem: service.publicKeyPem,
      }
    : undefined;
}

/** Paid plans. Without these settings a build has none and shows none. */
export function billingChannel(env = process.env) {
  const service = signedService(
    env,
    "TEYRIN_BILLING_URL",
    "TEYRIN_LICENCE_PUBLIC_KEY_FILE",
  );
  return service
    ? {
        schemaVersion: 1,
        serviceUrl: service.address,
        publicKeyPem: service.publicKeyPem,
      }
    : undefined;
}

/** Where phones connect from anywhere. Without it a build doesn't offer that. */
export function phoneLink(env = process.env) {
  const address = env.TEYRIN_PHONE_LINK_URL?.trim();
  if (!address) return undefined;
  const url = new URL(address);
  if (url.protocol !== "https:" || url.href !== `${url.origin}/`) {
    throw new Error("TEYRIN_PHONE_LINK_URL must be an https: address alone.");
  }
  return { schemaVersion: 1, relayUrl: url.origin };
}

/** Set only by scripts/windows-store.mjs, for the Microsoft Store copy. */
export function storePackage(env = process.env) {
  const familyName = env.TEYRIN_STORE_FAMILY_NAME?.trim();
  if (!familyName) return undefined;
  if (
    !/^[A-Za-z0-9][A-Za-z0-9.-]{2,49}_[a-hjkmnp-tv-z0-9]{13}$/u.test(familyName)
  ) {
    throw new Error("TEYRIN_STORE_FAMILY_NAME isn't a package family name.");
  }
  return { schemaVersion: 1, familyName };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = join(desktopRoot, "dist", "main", "build-info.json");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(buildInfo(), null, 2) + "\n");
  for (const [name, channel] of [
    ["release-channel.json", releaseChannel()],
    ["billing-channel.json", billingChannel()],
    ["phone-link.json", phoneLink()],
    ["windows-store.json", storePackage()],
  ]) {
    const file = join(dirname(target), name);
    if (channel) writeFileSync(file, JSON.stringify(channel, null, 2) + "\n");
    else rmSync(file, { force: true });
  }
}
