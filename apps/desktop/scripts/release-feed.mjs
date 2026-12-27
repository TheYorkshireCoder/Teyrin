// Prepares a Mac release for Teyrin's own updater. It uploads nothing.
//
//   node scripts/release-feed.mjs keys <folder>
//     Makes the release key pair, once. Keep the private key out of the repo.
//   node scripts/release-feed.mjs licence-keys <folder>
//     The same for the key that signs paid plans. docs/subscriptions.md
//   node scripts/release-feed.mjs pack --app <Teyrin.app> --key <private.pem>
//     --url <https address the zip will have> --out <folder>
//     Zips the signed, notarised app and writes the signed feed beside it.
//   node scripts/release-feed.mjs announce --platform linux --arch x64
//     --file <Teyrin-….deb> --build <build-info.json> --version <x.y.z>
//     --key <private.pem> --url <https address of the file> --out <folder>
//     Signs the news of a Linux or Windows version. Teyrin then shows it and
//     opens the download page; it installs nothing there.
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function makeKeys(folder, name = "update") {
  const target = resolve(folder);
  const rel = relative(repoRoot, target);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new Error("Choose a folder outside the repository.");
  }
  const privateFile = join(target, `teyrin-${name}-private.pem`);
  const publicFile = join(target, `teyrin-${name}-public.pem`);
  if (existsSync(privateFile)) {
    throw new Error(`${privateFile} already exists; it is not replaced.`);
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  mkdirSync(target, { mode: 0o700, recursive: true });
  writeFileSync(
    privateFile,
    privateKey.export({ format: "pem", type: "pkcs8" }),
    { flag: "wx", mode: 0o600 },
  );
  writeFileSync(publicFile, publicKey.export({ format: "pem", type: "spki" }));
  return { privateFile, publicFile };
}

export function signFeed(manifest, privateKeyPem) {
  const manifestJson = JSON.stringify(manifest);
  return {
    keyId: "teyrin-release-1",
    manifestJson,
    signatureBase64: sign(
      null,
      Buffer.from(manifestJson, "utf8"),
      createPrivateKey(privateKeyPem),
    ).toString("base64"),
  };
}

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Reads one JSON file from the packed app (app.asar: a header, then files). */
export function insideApp(app, file) {
  const handle = openSync(join(app, "Contents/Resources/app.asar"), "r");
  try {
    const read = (length, position) => {
      const bytes = Buffer.alloc(length);
      readSync(handle, bytes, 0, length, position);
      return bytes;
    };
    const sizes = read(16, 0);
    const header = JSON.parse(
      read(sizes.readUInt32LE(12), 16).toString("utf8"),
    );
    const entry = file
      .split("/")
      .reduce((folder, name) => folder?.files?.[name], header);
    if (!entry?.size) throw new Error(`The app has no ${file}.`);
    const start = 8 + sizes.readUInt32LE(4) + Number(entry.offset);
    return JSON.parse(read(entry.size, start).toString("utf8"));
  } finally {
    closeSync(handle);
  }
}

export async function announce(values) {
  for (const name of [
    "build",
    "file",
    "key",
    "out",
    "platform",
    "url",
    "version",
  ]) {
    if (!values[name]) throw new Error(`--${name} is needed.`);
  }
  if (values.platform !== "linux" && values.platform !== "win32") {
    throw new Error("--platform is linux or win32; use pack for a Mac.");
  }
  if (new URL(values.url).protocol !== "https:") {
    throw new Error("--url must use HTTPS.");
  }
  if (!values.file.includes(values.version)) {
    throw new Error("The file's name does not have that version in it.");
  }
  const build = JSON.parse(readFileSync(values.build, "utf8"));
  if (build.dirty) {
    throw new Error("This build has uncommitted changes. Build from a commit.");
  }
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const feed = join(
    out,
    `teyrin-${values.platform === "linux" ? "linux" : "windows"}-${values.arch}.json`,
  );
  const manifest = {
    schemaVersion: 1,
    channel: values.channel,
    version: values.version,
    builtAt: build.builtAt,
    commit: build.commit,
    platform: values.platform,
    arch: values.arch,
    artifactUrl: values.url,
    artifactSha256: await sha256(values.file),
    artifactSizeBytes: statSync(values.file).size,
  };
  writeFileSync(
    feed,
    JSON.stringify(
      signFeed(manifest, readFileSync(values.key, "utf8")),
      null,
      2,
    ) + "\n",
  );
  return { feed };
}

async function pack(values) {
  for (const name of ["app", "key", "out", "url"]) {
    if (!values[name]) throw new Error(`--${name} is needed.`);
  }
  if (new URL(values.url).protocol !== "https:") {
    throw new Error("--url must use HTTPS.");
  }
  const app = resolve(values.app);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  // Fails unless Apple's notarisation ticket is attached.
  execFileSync("/usr/bin/xcrun", ["stapler", "validate", app]);
  const { version } = insideApp(app, "package.json");
  const build = insideApp(app, "dist/main/build-info.json");
  if (build.dirty) {
    throw new Error("This build has uncommitted changes. Build from a commit.");
  }
  // Without this the released copy would never look for the next update.
  insideApp(app, "dist/main/release-channel.json");
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const zip = join(out, `Teyrin-${version}-mac-${values.arch}.zip`);
  execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip]);
  const feed = join(out, `teyrin-mac-${values.arch}.json`);
  const manifest = {
    schemaVersion: 1,
    channel: values.channel,
    version,
    builtAt: build.builtAt,
    commit: build.commit,
    platform: "darwin",
    arch: values.arch,
    artifactUrl: values.url,
    artifactSha256: await sha256(zip),
    artifactSizeBytes: statSync(zip).size,
  };
  writeFileSync(
    feed,
    JSON.stringify(
      signFeed(manifest, readFileSync(values.key, "utf8")),
      null,
      2,
    ) + "\n",
  );
  return { feed, zip };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      app: { type: "string" },
      build: { type: "string" },
      file: { type: "string" },
      platform: { type: "string" },
      version: { type: "string" },
      arch: { default: "arm64", type: "string" },
      channel: { default: "stable", type: "string" },
      key: { type: "string" },
      out: { type: "string" },
      url: { type: "string" },
    },
  });
  try {
    const [command, folder] = positionals;
    if (command === "keys" && folder) console.log(makeKeys(folder));
    else if (command === "licence-keys" && folder)
      console.log(makeKeys(folder, "licence"));
    else if (command === "pack") console.log(await pack(values));
    else if (command === "announce") console.log(await announce(values));
    else
      throw new Error(
        "Use: release-feed.mjs keys|licence-keys <folder> | pack --app … | announce --platform …",
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
