// The Microsoft Store copy of Teyrin. On Windows:
//
//   node scripts/windows-store.mjs pack        makes the package to upload
//   node scripts/windows-store.mjs pack --trial  the same, before a name is reserved
//   node scripts/windows-store.mjs try         installs it on this PC and checks it
//   node scripts/windows-store.mjs remove      takes that copy off again
//
// Microsoft signs the package after approving it, so nothing here needs a
// certificate. The name and publisher come from Partner Center (Product
// identity) and are public: packaging/windows-store/identity.json holds them.
import { Buffer } from "node:buffer";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Unzip, UnzipInflate } from "fflate";

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const storeFolder = join(desktopRoot, "packaging", "windows-store");
const releaseFolder = join(desktopRoot, "release");
const installedFolder = join(releaseFolder, "windows-store-try");
export const IDENTITY_FILE = join(storeFolder, "identity.json");

/** For trying a package out before the name is reserved. Never uploaded. */
export const TRIAL_IDENTITY = {
  name: "FieldRadar.Teyrin.Trial",
  publisher: "CN=00000000-0000-0000-0000-000000000000",
  publisherDisplayName: "FIELDRADAR LTD",
};

/** Windows 10 version 2004: the first with everything the manifest uses. */
const MIN_WINDOWS = "10.0.19041.0";
const TESTED_WINDOWS = "10.0.26100.0";

export function parseIdentity(raw) {
  const { name, publisher, publisherDisplayName } = JSON.parse(raw);
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{2,49}$/u.test(name ?? "")) {
    throw new Error("name isn't a Package/Identity/Name from Partner Center.");
  }
  if (!/^CN=[^'"<>&\r\n]{1,200}$/u.test(publisher ?? "")) {
    throw new Error(
      "publisher isn't a Package/Identity/Publisher from Partner Center.",
    );
  }
  if (!/^[^'"<>&\r\n]{1,256}$/u.test(publisherDisplayName ?? "")) {
    throw new Error("publisherDisplayName is missing.");
  }
  return { name, publisher, publisherDisplayName };
}

const ID_LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";

/** Windows' own short code for a publisher, the end of the family name. */
export function publisherId(publisher) {
  const hash = createHash("sha256")
    .update(Buffer.from(publisher, "utf16le"))
    .digest();
  let bits = "";
  for (const byte of hash.subarray(0, 8)) {
    bits += byte.toString(2).padStart(8, "0");
  }
  return (bits + "0").replace(
    /[01]{5}/gu,
    (five) => ID_LETTERS[parseInt(five, 2)],
  );
}

export function familyName({ name, publisher }) {
  return `${name}_${publisherId(publisher)}`;
}

/**
 * The Store refuses a version that starts with 0 and keeps the last number for
 * itself, so 0.10.7 is 1.10.7.0 there and 1.0.0 will be 2.0.0.0.
 */
export function storeVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!match) throw new Error(`${version} can't be a Store version.`);
  return `${Number(match[1]) + 1}.${match[2]}.${match[3]}.0`;
}

export function stampManifest(xml, version) {
  const stamped = xml.replace(
    /(<Identity\b[^>]*\bVersion=")[^"]*"/u,
    `$1${storeVersion(version)}"`,
  );
  if (stamped === xml) throw new Error("The manifest has no version to set.");
  return stamped;
}

export function storeEnvironment(identity, env = process.env) {
  if (env.TEYRIN_UPDATE_FEED_URL || env.TEYRIN_UPDATE_PUBLIC_KEY_FILE) {
    throw new Error("The Store updates this copy. Unset TEYRIN_UPDATE_….");
  }
  return {
    TEYRIN_FEEDBACK_URL: "mailto:hello@teyrin.app",
    TEYRIN_PHONE_LINK_URL: "https://link.teyrin.app",
    ...env,
    TEYRIN_STORE_FAMILY_NAME: familyName(identity),
  };
}

export function builderConfig(identity, version) {
  return {
    appx: {
      applicationId: "Teyrin",
      artifactName: "Teyrin-${version}-store-${arch}.${ext}",
      backgroundColor: "#08131b",
      customManifestPath: "AppxManifest.xml",
      displayName: "Teyrin",
      identityName: identity.name,
      languages: ["en-GB", "en-US"],
      maxVersionTested: TESTED_WINDOWS,
      minVersion: MIN_WINDOWS,
      publisher: identity.publisher,
      publisherDisplayName: identity.publisherDisplayName,
    },
    appxManifestCreated: (path) => {
      writeFileSync(path, stampManifest(readFileSync(path, "utf8"), version));
    },
    directories: { buildResources: storeFolder, output: "release" },
  };
}

/** Where a file in the package goes, or nothing for the package's own seals. */
export function unpackedPath(entry, folder) {
  const name = decodeURIComponent(entry).replaceAll("\\", "/");
  if (
    name.endsWith("/") ||
    /^(?:AppxBlockMap\.xml|AppxSignature\.p7x|\[Content_Types\]\.xml|AppxMetadata\/.*)$/iu.test(
      name,
    )
  ) {
    return undefined;
  }
  const target = resolve(folder, name);
  if (!target.startsWith(resolve(folder) + sep)) {
    throw new Error(`${entry} would land outside the folder.`);
  }
  return target;
}

export function unpack(file, folder) {
  let files = 0;
  const unzip = new Unzip((entry) => {
    const target = unpackedPath(entry.name, folder);
    if (!target) return;
    const parts = [];
    entry.ondata = (error, chunk, final) => {
      if (error) throw error;
      parts.push(chunk);
      if (!final) return;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.concat(parts));
      files += 1;
    };
    entry.start();
  });
  unzip.register(UnzipInflate);
  const bytes = readFileSync(file);
  const step = 4 * 1024 * 1024;
  for (let at = 0; at < bytes.length; at += step) {
    unzip.push(bytes.subarray(at, at + step), at + step >= bytes.length);
  }
  return files;
}

function onlyOnWindows() {
  if (process.platform !== "win32") {
    throw new Error("Run this on Windows: Microsoft's package tools need it.");
  }
}

function powershell(command, env = {}) {
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", env: { ...process.env, ...env } },
  ).trim();
}

function identityFor(trial) {
  if (trial) return TRIAL_IDENTITY;
  if (!existsSync(IDENTITY_FILE)) {
    throw new Error(
      `Reserve the name in Partner Center, then put name, publisher and publisherDisplayName from Product identity in ${IDENTITY_FILE}. To try it first, add --trial.`,
    );
  }
  return parseIdentity(readFileSync(IDENTITY_FILE, "utf8"));
}

async function pack(trial) {
  onlyOnWindows();
  const { version } = JSON.parse(
    readFileSync(join(desktopRoot, "package.json"), "utf8"),
  );
  const identity = identityFor(trial);
  const env = storeEnvironment(identity);
  const run = (command) =>
    execSync(command, { cwd: desktopRoot, env, stdio: "inherit" });
  run("corepack pnpm run build");
  const { Arch, build, Platform } = await import("electron-builder");
  const made = await build({
    config: builderConfig(identity, version),
    projectDir: desktopRoot,
    publish: "never",
    targets: Platform.WINDOWS.createTarget("appx", Arch.x64),
  });
  run(
    "node ../../scripts/check-package-artifact.mjs release/win-unpacked/resources/app.asar",
  );
  const file = made.find((path) => path.endsWith(".appx"));
  if (!file) throw new Error("No package was made.");
  const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
  console.log(
    `\nMade ${file}\nVersion in the Store: ${storeVersion(version)}\nSHA-256: ${digest}${trial ? "\nThis is a trial copy. Don't upload it." : ""}`,
  );
}

function latestPackage() {
  const files = existsSync(releaseFolder)
    ? readdirSync(releaseFolder)
        .filter((name) => /-store-x64\.appx$/u.test(name))
        .map((name) => join(releaseFolder, name))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    : [];
  if (!files[0]) throw new Error("Run pack first.");
  return files[0];
}

export function readManifestIdentity(xml) {
  const name = /<Identity\b[^>]*\bName=(["'])([^"']+)\1/u.exec(xml)?.[2];
  const publisher = /<Identity\b[^>]*\bPublisher=(["'])([^"']+)\1/u.exec(
    xml,
  )?.[2];
  return name && publisher ? { name, publisher } : undefined;
}

function installedIdentity() {
  const manifest = join(installedFolder, "AppxManifest.xml");
  if (!existsSync(manifest)) return undefined;
  return readManifestIdentity(readFileSync(manifest, "utf8"));
}

function remove() {
  onlyOnWindows();
  const identity = installedIdentity();
  if (!identity) return false;
  powershell(
    "Get-AppxPackage -Name $env:TEYRIN_NAME | Where-Object IsDevelopmentMode | Remove-AppxPackage",
    { TEYRIN_NAME: identity.name },
  );
  rmSync(installedFolder, { force: true, recursive: true });
  return true;
}

async function tryOut() {
  onlyOnWindows();
  const file = latestPackage();
  remove();
  mkdirSync(installedFolder, { recursive: true });
  console.log(`Unpacked ${unpack(file, installedFolder)} files.`);
  const manifest = join(installedFolder, "AppxManifest.xml");
  try {
    powershell("Add-AppxPackage -Register $env:TEYRIN_MANIFEST", {
      TEYRIN_MANIFEST: manifest,
    });
  } catch (cause) {
    throw new Error(
      "Windows refused to install it. Switch on Developer Mode in Settings > System > For developers (or Privacy & security on some versions), then try again.",
      { cause },
    );
  }
  const family = familyName(installedIdentity());
  const own = join(
    process.env.LOCALAPPDATA,
    "Packages",
    family,
    "LocalCache",
    "Teyrin",
  );
  // The usual folder, which a copy from the website may be using.
  const usual = join(process.env.APPDATA, "@teyrin", "desktop");
  const usualWasThere = existsSync(usual);
  console.log("Installed. Opening Teyrin…");
  // Explorer's exit code says nothing about whether the app opened.
  spawnSync("explorer.exe", [`shell:AppsFolder\\${family}!Teyrin`]);
  const state = join(own, "Local State");
  for (let waited = 0; waited < 60 && !existsSync(state); waited += 1) {
    await sleep(1_000);
  }
  await sleep(5_000);
  const running = powershell(
    "@(Get-Process Teyrin -ErrorAction SilentlyContinue | Where-Object { $_.Path -like ($env:TEYRIN_FOLDER + '*') }).Count",
    { TEYRIN_FOLDER: installedFolder },
  );
  const checks = [
    ["Teyrin opened and stayed open", Number(running) > 0],
    ["Its data is where other programs can find it", existsSync(state)],
    [
      "It kept out of the website copy's folder",
      usualWasThere || !existsSync(usual),
    ],
  ];
  for (const [what, ok] of checks)
    console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  console.log(`Data folder: ${own}`);
  if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === "pack") await pack(rest.includes("--trial"));
    else if (command === "try") await tryOut();
    else if (command === "remove") {
      console.log(remove() ? "Removed." : "Nothing to remove.");
    } else {
      throw new Error("Use: windows-store.mjs pack [--trial] | try | remove");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
