// Runs the phone apps' own networking code against the real phone link and the
// real desktop phone server, all on this computer.
//
//   corepack pnpm test:phone-link [android] [ios]
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

import { detectAndroidSdk, detectJavaHome } from "./deliver-android.mjs";

const XCODE = "/Applications/Xcode.app/Contents/Developer";
const root = fileURLToPath(new URL("..", import.meta.url));
const run = (args, cwd = root) => {
  const { status } = spawnSync("corepack", ["pnpm", ...args], {
    cwd,
    stdio: "inherit",
  });
  if (status !== 0) process.exit(status);
};
run(["--filter", "@teyrin/companion-protocol", "build"]);
run(["--filter", "@teyrin/phone-link", "build"]);
run(
  ["exec", "tsc", "-p", "tsconfig.main-test.json"],
  join(root, "apps/desktop"),
);

const fixture = await import(
  new URL(
    "../apps/desktop/test-dist/tests-main/phone-link-fixture.js",
    import.meta.url,
  )
);
const folder = await mkdtemp(join(tmpdir(), "teyrin-phone-link-"));
const relay = await fixture.startLink();
const computer = await fixture.startComputer(folder, fixture.relayUrl(relay));
await computer.link.waitUntilOnline(10_000);

/** What the test on the phone's side may ask the computer to do. */
const actions = {
  "/code": () => {
    const { fingerprint, serverUrl } = computer.link.address;
    const { uri } = computer.auth.issuePairingSession(
      serverUrl,
      "Test computer",
      fingerprint,
    );
    return uri;
  },
  "/drop": async () => {
    computer.link.reconnect();
    return String(await computer.link.waitUntilOnline(10_000));
  },
  "/file": () => createHash("sha256").update(computer.file).digest("hex"),
  "/remove": async () => {
    for (const { deviceId } of computer.auth.listDevices()) {
      await computer.auth.revokeDevice(deviceId);
      computer.server.disconnectDevice(deviceId);
    }
    return "ok";
  },
  "/start": async () => {
    computer.start();
    return String(await computer.link.waitUntilOnline(10_000));
  },
  "/stop": () => {
    computer.link.stop();
    return "ok";
  },
  "/uploads": () => String(computer.uploads.at(-1)?.length ?? 0),
};
const control = createServer(async (request, response) => {
  try {
    response.end(await actions[request.url]());
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
});
await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));

const address = `http://127.0.0.1:${control.address().port}`;
const suites = {
  android: () => [
    process.platform === "win32" ? "gradlew.bat" : "./gradlew",
    [
      ":app:testDebugUnitTest",
      "--tests",
      "com.teyrin.companion.data.PhoneLinkEndToEndTest",
      "--rerun",
    ],
    "apps/android",
    { ANDROID_HOME: detectAndroidSdk(), JAVA_HOME: detectJavaHome() },
  ],
  ios: () => [
    "swift",
    ["test", "--filter", "EndToEndTests"],
    "apps/ios/TeyrinCore",
    existsSync(XCODE) ? { DEVELOPER_DIR: XCODE } : {},
  ],
};
const asked = process.argv.slice(2);
// The iPhone app's networking runs on a Mac, without a simulator.
const chosen =
  asked.length > 0
    ? asked
    : ["android", ...(process.platform === "darwin" ? ["ios"] : [])];
let status = 0;
for (const name of chosen) {
  const [command, args, folderName, tools] = suites[name]();
  const child = spawn(command, args, {
    cwd: join(root, folderName),
    env: { ...process.env, ...tools, TEYRIN_PHONE_LINK_TEST: address },
    stdio: "inherit",
  });
  const code = await new Promise((resolve) => child.on("exit", resolve));
  if (code !== 0) status = code ?? 1;
}
control.close();
await computer.stop();
await relay.stop();
await rm(folder, { force: true, recursive: true });
process.exit(status);
