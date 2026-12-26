import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { zipSync } from "fflate";

import {
  builderConfig,
  familyName,
  parseIdentity,
  publisherId,
  readManifestIdentity,
  storeEnvironment,
  storeVersion,
  TRIAL_IDENTITY,
  unpack,
  unpackedPath,
} from "./windows-store.mjs";
import { storePackage } from "./write-build-info.mjs";

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const icons = join(desktopRoot, "packaging", "windows-store", "appx");

test("the family name is worked out the way Windows does it", () => {
  // Microsoft's own, on every Windows computer.
  assert.equal(
    publisherId(
      "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    ),
    "8wekyb3d8bbwe",
  );
  assert.equal(
    publisherId(
      "CN=Microsoft Windows, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    ),
    "cw5n1h2txyewy",
  );
  assert.deepEqual(
    storePackage({ TEYRIN_STORE_FAMILY_NAME: familyName(TRIAL_IDENTITY) }),
    { familyName: familyName(TRIAL_IDENTITY), schemaVersion: 1 },
  );
  assert.equal(storePackage({}), undefined);
  assert.throws(() => storePackage({ TEYRIN_STORE_FAMILY_NAME: "../up" }));
});

test("versions suit the Store and always go up", () => {
  assert.equal(storeVersion("0.10.7"), "1.10.7.0");
  assert.equal(storeVersion("1.0.0"), "2.0.0.0");
  assert.throws(() => storeVersion("1.0.0-beta.1"));
});

test("an identity is only what Partner Center gives", () => {
  assert.deepEqual(
    parseIdentity(JSON.stringify(TRIAL_IDENTITY)),
    TRIAL_IDENTITY,
  );
  for (const wrong of [
    { name: "a b" },
    { publisher: "Teyrin" },
    { publisher: "CN=x' Version='9" },
    { publisherDisplayName: "" },
  ]) {
    assert.throws(() =>
      parseIdentity(JSON.stringify({ ...TRIAL_IDENTITY, ...wrong })),
    );
  }
});

test("a Store copy is never given an update feed", () => {
  assert.throws(() =>
    storeEnvironment(TRIAL_IDENTITY, { TEYRIN_UPDATE_FEED_URL: "https://x" }),
  );
  const env = storeEnvironment(TRIAL_IDENTITY, {});
  assert.equal(env.TEYRIN_STORE_FAMILY_NAME, familyName(TRIAL_IDENTITY));
});

test("readManifestIdentity accepts both single- and double-quoted attributes", () => {
  assert.deepEqual(
    readManifestIdentity(
      `<Identity Name="FieldRadar.Teyrin" Publisher='CN=ABC' Version="1.0.0.0" />`,
    ),
    { name: "FieldRadar.Teyrin", publisher: "CN=ABC" },
  );
  assert.deepEqual(
    readManifestIdentity(
      `<Identity Name='FieldRadar.Teyrin' Publisher="CN=DEF" Version="1.0.0.0" />`,
    ),
    { name: "FieldRadar.Teyrin", publisher: "CN=DEF" },
  );
  assert.equal(readManifestIdentity("<Package/>"), undefined);
});

test("the packing tool writes the manifest Teyrin needs", async () => {
  const require = createRequire(
    createRequire(import.meta.url).resolve("electron-builder"),
  );
  const root = dirname(dirname(require.resolve("app-builder-lib")));
  const { default: AppxTarget } = require(join(root, "out/targets/AppxTarget"));
  const { Arch } = require("builder-util");
  const config = builderConfig(TRIAL_IDENTITY, "0.10.7");
  const target = Object.create(AppxTarget.prototype);
  target.options = config.appx;
  target.packager = {
    appInfo: {
      companyName: "Teyrin",
      description: "Teyrin desktop application",
      getVersionInWeirdWindowsForm: () => "0.10.7.0",
      productFilename: "Teyrin",
      productName: "Teyrin",
    },
    config: {},
    getResource: async (name) =>
      name && join(config.directories.buildResources, name),
    info: { appDir: desktopRoot, metadata: { dependencies: {} } },
    platformSpecificBuildOptions: {},
  };
  const folder = mkdtempSync(join(tmpdir(), "teyrin-store-"));
  try {
    const file = join(folder, "AppxManifest.xml");
    await target.writeManifest(
      file,
      Arch.x64,
      TRIAL_IDENTITY.publisher,
      readdirSync(icons),
    );
    config.appxManifestCreated(file);
    const xml = readFileSync(file, "utf8");
    assert.doesNotMatch(xml.replace(/<!--[\s\S]*?-->/gu, ""), /\$\{/u);
    assert.match(xml, /Version="1\.10\.7\.0"/u);
    assert.match(xml, /Name="FieldRadar\.Teyrin\.Trial"/u);
    assert.match(xml, /Executable="app\\Teyrin\.exe"/u);
    assert.match(xml, /uap10:Parameters="--background"/u);
    assert.match(xml, /TaskId="TeyrinStartup" Enabled="false"/u);
    // Asking for more than it needs would hold up or fail the review.
    assert.deepEqual(
      [...xml.matchAll(/Capability Name="(\w+)"/gu)].map(([, name]) => name),
      ["runFullTrust", "microphone"],
    );
    // Every picture it names is there.
    for (const [, name] of xml.matchAll(/"assets\\(\w+)\.png"/gu)) {
      assert.ok(existsSync(join(icons, `${name}.scale-200.png`)), name);
    }
    if (process.env.TEYRIN_MANIFEST_OUT) {
      writeFileSync(process.env.TEYRIN_MANIFEST_OUT, xml);
    }
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});

test("a package unpacks inside its folder, without the parts Windows seals", () => {
  const folder = mkdtempSync(join(tmpdir(), "teyrin-store-"));
  try {
    const file = join(folder, "t.appx");
    writeFileSync(
      file,
      zipSync({
        "%5BContent_Types%5D.xml": new Uint8Array(1),
        "[Content_Types].xml": new Uint8Array(1),
        "AppxBlockMap.xml": new Uint8Array(1),
        "AppxManifest.xml": Buffer.from("<Package/>"),
        "app/a%20b/%40c.txt": Buffer.from("x".repeat(200_000)),
      }),
    );
    const out = join(folder, "out");
    assert.equal(unpack(file, out), 2);
    assert.deepEqual(readdirSync(out).sort(), ["AppxManifest.xml", "app"]);
    assert.equal(
      readFileSync(join(out, "app", "a b", "@c.txt"), "utf8").length,
      200_000,
    );
    assert.throws(() => unpackedPath("../../evil.txt", out));
    assert.throws(() => unpackedPath("%2e%2e/evil.txt", out));
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
});
