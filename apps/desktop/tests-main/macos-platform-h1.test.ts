import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

import {
  buildLimaExecArgs,
  createCodeSandbox,
  WslCodeSandbox,
} from "../src/main/code-sandbox.js";
import { SeatbeltCodeSandbox } from "../src/main/seatbelt-code-sandbox.js";
import { normalizeHostPathForCompare } from "../src/main/code-host-workspace.js";
import {
  parseTailscaleServeStatus,
  resolveTailscaleBinary,
} from "../src/main/companion-tailscale.js";
import { resolveMacOsSofficePath } from "../src/main/document-authoring.js";
import { normalizeGitPathForCompare } from "../src/main/host-git.js";
import {
  buildLimaInstanceConfigYaml,
  buildSafeLimaHostEnv,
  DEFAULT_LIMA_INSTANCE_NAME,
  LimaVmController,
  resolveLimactlPath,
} from "../src/main/lima-vm.js";
import {
  mergeMacOsPathEntries,
  macOsLoginProbeEnvironment,
  resolveMacOsBinary,
  resolveMacOsLoginPath,
} from "../src/main/macos-path.js";
import {
  defaultBrowserStopHotkeyLabel,
  defaultQuickCaptureShortcut,
  QuickCaptureManager,
  type QuickCaptureElectronAdapterV1,
} from "../src/main/quick-capture.js";
import {
  resolveLoginItemSettings,
  resolveTrayIconAssetCandidates,
  shouldShutdownOnWindowAllClosed,
} from "../src/main/tray-lifecycle.js";
import {
  DesktopVoiceRuntime,
  parseMacOsSayVoices,
} from "../src/main/voice-runtime.js";

test("macOS login-shell PATH resolver merges Homebrew and user-local bins without secrets", () => {
  assert.deepEqual(
    macOsLoginProbeEnvironment({
      HOME: "/Users/owner",
      PATH: "/usr/bin:/bin",
      USER: "owner",
      OPENAI_API_KEY: "secret",
      AWS_SESSION_TOKEN: "secret",
      CUSTOM_CREDENTIAL: "secret",
    }),
    { HOME: "/Users/owner", PATH: "/usr/bin:/bin", USER: "owner" },
  );
  const resolved = resolveMacOsLoginPath({
    env: {
      HOME: "/Users/owner",
      PATH: "/usr/bin:/bin",
      SHELL: "/bin/zsh",
    },
    homeDir: "/Users/owner",
    platform: "darwin",
    runShell: () =>
      "noisy banner\n__TEYRIN_PATH__/opt/homebrew/bin:/usr/local/bin__TEYRIN_PATH__\n",
  });
  assert.ok(resolved.startsWith("/opt/homebrew/bin:/usr/local/bin"));
  assert.ok(resolved.includes("/Users/owner/.local/bin"));
  assert.ok(resolved.includes("/Users/owner/.npm-global/bin"));
  assert.equal(resolved.includes("noisy banner"), false);

  assert.equal(
    mergeMacOsPathEntries("/opt/homebrew/bin:/usr/bin", [
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ]),
    "/opt/homebrew/bin:/usr/bin:/usr/local/bin",
  );

  const binary = resolveMacOsBinary("limactl", {
    env: { PATH: "/usr/bin:/bin" },
    fileExists: (candidate) => candidate === "/opt/homebrew/bin/limactl",
    platform: "darwin",
  });
  assert.equal(binary, "/opt/homebrew/bin/limactl");
});

test("Tailscale and LibreOffice macOS resolvers check app bundles and Homebrew", () => {
  assert.equal(
    resolveTailscaleBinary({
      fileExists: (candidate) =>
        candidate === "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      platform: "darwin",
    }),
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  );
  assert.equal(
    resolveTailscaleBinary({
      fileExists: (candidate) =>
        candidate === "C:\\Program Files\\Tailscale\\tailscale.exe",
      platform: "win32",
    }),
    "C:\\Program Files\\Tailscale\\tailscale.exe",
  );
  assert.equal(
    resolveMacOsSofficePath({
      fileExists: (candidate) =>
        candidate === "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    }),
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
  );
  assert.equal(
    resolveLimactlPath({
      fileExists: (candidate) => candidate === "/opt/homebrew/bin/limactl",
      platform: "darwin",
    }),
    "/opt/homebrew/bin/limactl",
  );
});

test("Lima VM YAML enforces vz, ARM64, zero host mounts, 2-3 GiB RAM cap, and safe env", () => {
  const yaml = buildLimaInstanceConfigYaml({ memoryGiB: 16 });
  assert.match(yaml, /^vmType: "vz"/m);
  assert.match(yaml, /^arch: "aarch64"/m);
  assert.match(yaml, /^mounts: \[\]/m);
  assert.match(yaml, /^memory: "3GiB"/m);
  assert.match(yaml, /loadDotSSHPubKeys: false/);
  assert.match(yaml, /forwardAgent: false/);
  // Ubuntu 24.04 blocks the user namespace the sandbox's unshare needs.
  assert.match(
    yaml,
    /sysctl -q -w kernel\.apparmor_restrict_unprivileged_userns=0/,
  );
  assert.match(yaml, /60-teyrin-sandbox-userns\.conf/);

  const offlineArgs = buildLimaExecArgs(DEFAULT_LIMA_INSTANCE_NAME, {
    body: "echo ok",
    timeoutSeconds: 30,
  });
  assert.equal(offlineArgs.includes("--net"), true);
  assert.equal(offlineArgs.includes("/usr/bin/unshare"), true);

  const onlineArgs = buildLimaExecArgs(DEFAULT_LIMA_INSTANCE_NAME, {
    body: "npm test",
    network: true,
    timeoutSeconds: 60,
  });
  assert.equal(onlineArgs.includes("--net"), false);

  const safeEnv = buildSafeLimaHostEnv({
    HOME: "/Users/owner",
    OPENAI_API_KEY: "dummy-key",
    PATH: "/usr/bin",
  });
  assert.equal(safeEnv["OPENAI_API_KEY"], undefined);
  assert.ok(safeEnv["PATH"]?.includes("/opt/homebrew/bin"));
});

test("Lima VM start lifts the user-namespace block on existing VMs and self-tests the sandbox", async () => {
  const inputs: string[] = [];
  const controller = new LimaVmController({
    idleStopMs: 60_000,
    instanceName: "teyrin-test-userns",
    limactlPath: "limactl",
    runCommand: async (_cmd, args, options) => {
      if (args[0] === "list") {
        return {
          exitCode: 0,
          output: JSON.stringify({
            name: "teyrin-test-userns",
            status: "Running",
          }),
        };
      }
      if (options?.input) inputs.push(options.input.toString("utf8"));
      return { exitCode: 0, output: "" };
    },
  });
  await controller.ensureRunning();
  controller.beginOperation();
  controller.endOperation();
  const setup = inputs.join("\n");
  assert.match(
    setup,
    /sysctl -q -w kernel\.apparmor_restrict_unprivileged_userns=0/,
  );
  assert.match(
    setup,
    /runuser -u teyrin-code -- \/usr\/bin\/unshare --pid --fork --kill-child --map-current-user --mount-proc --net \/bin\/true/,
  );
  await controller.stopNow();
});

test("createCodeSandbox selects WSL on Windows and Seatbelt on macOS, and optional Lima idle auto-stop runs", async () => {
  assert.ok(createCodeSandbox({ platform: "win32" }) instanceof WslCodeSandbox);
  const macSandbox = createCodeSandbox({
    platform: "darwin",
    workspaceRoot: "/teyrin-test-workspaces",
  });
  assert.ok(macSandbox instanceof SeatbeltCodeSandbox);
  assert.equal(
    macSandbox.workspacePath("ws_0123456789ab"),
    resolve("/teyrin-test-workspaces", "ws_0123456789ab"),
  );

  const commands: string[][] = [];
  const controller = new LimaVmController({
    idleStopMs: 25,
    instanceName: "teyrin-test-idle",
    limactlPath: "limactl",
    runCommand: async (_cmd, args) => {
      commands.push([...args]);
      return { exitCode: 0, output: "" };
    },
  });
  controller.beginOperation();
  controller.endOperation();
  const deadline = Date.now() + 1_000;
  while (
    Date.now() < deadline &&
    !commands.some(
      (args) => args[0] === "stop" && args[1] === "teyrin-test-idle",
    )
  ) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  assert.ok(
    commands.some(
      (args) => args[0] === "stop" && args[1] === "teyrin-test-idle",
    ),
    "Expected idle timer to invoke limactl stop",
  );
});

test("macOS window-all-closed keeps app alive for Dock activate while tray and login item adapt cleanly", () => {
  assert.deepEqual(
    shouldShutdownOnWindowAllClosed({
      companionEnabled: false,
      isQuitting: false,
      platform: "darwin",
      resourcesCleanedUp: false,
      runInTray: false,
    }),
    { shouldQuit: false, shouldShutdown: false },
  );
  assert.deepEqual(
    shouldShutdownOnWindowAllClosed({
      companionEnabled: false,
      isQuitting: true,
      platform: "darwin",
      resourcesCleanedUp: false,
      runInTray: false,
    }),
    { shouldQuit: false, shouldShutdown: true },
  );
  assert.deepEqual(
    shouldShutdownOnWindowAllClosed({
      companionEnabled: false,
      isQuitting: false,
      platform: "win32",
      resourcesCleanedUp: false,
      runInTray: false,
    }),
    { shouldQuit: true, shouldShutdown: true },
  );

  assert.deepEqual(
    resolveLoginItemSettings({
      execPath: "/Applications/Teyrin.app/Contents/MacOS/Teyrin",
      isPackaged: true,
      platform: "darwin",
      startWithWindows: true,
    }),
    { openAsHidden: true, openAtLogin: true },
  );

  assert.deepEqual(resolveTrayIconAssetCandidates("darwin")[0], {
    fileName: "teyrin-trayTemplate.png",
    isTemplate: true,
  });
  assert.deepEqual(resolveTrayIconAssetCandidates("win32")[0], {
    fileName: "teyrin.ico",
  });
});

test("macOS shortcuts default to Option+Space and Cmd+Shift+Esc", () => {
  assert.equal(defaultQuickCaptureShortcut("darwin"), "Option+Space");
  assert.equal(defaultQuickCaptureShortcut("win32"), "Alt+Space");
  assert.equal(defaultBrowserStopHotkeyLabel("darwin"), "Cmd+Shift+Esc");
  assert.equal(defaultBrowserStopHotkeyLabel("win32"), "Ctrl+Shift+Esc");

  const electronStub: QuickCaptureElectronAdapterV1 = {
    createWindow: () => {
      throw new Error("not used");
    },
    getCursorWorkArea: () => ({ height: 900, width: 1440, x: 0, y: 0 }),
    registerShortcut: () => true,
    unregisterShortcut: () => undefined,
  };
  const manager = new QuickCaptureManager({
    electron: electronStub,
    onCapture: () => undefined,
    platform: "darwin",
    preloadPath: "/tmp/preload.js",
  });
  assert.equal(manager.getConfig().shortcut, "Option+Space");
});

test("macOS voice runtime probes say voices, never spawns PowerShell, and gives clear guidance", async () => {
  assert.deepEqual(
    parseMacOsSayVoices(
      [
        "Alex                en_US    # Hello!",
        "Samantha            en_US    # Hi there.",
        "Eddy (English (UK)) en_GB    # Cheerful.",
      ].join("\n"),
    ),
    ["Alex", "Samantha", "Eddy (English (UK))"],
  );

  let powerShellCalled = false;
  const runtime = await DesktopVoiceRuntime.create({
    fileExists: () => false,
    platform: "darwin",
    readProviderCredential: () => null,
    runMacCommand: async () => ({
      stdout:
        "Samantha            en_US    # Hi\nDaniel              en_GB    # Yo\n",
      stderr: "",
    }),
    runPowerShell: async () => {
      powerShellCalled = true;
      throw new Error("PowerShell must never run on macOS");
    },
  });

  const status = await runtime.getStatus();
  assert.equal(powerShellCalled, false);
  assert.equal(status.localWindowsSttAvailable, false);
  assert.equal(status.localMacOsSttAvailable, false);
  assert.deepEqual(status.systemTtsVoices, ["Samantha", "Daniel"]);
  assert.equal(status.effectiveDefaultSttEngine, "local-macos");

  const dummyWav = Buffer.alloc(48);
  dummyWav.write("RIFF", 0, "ascii");
  dummyWav.writeUInt32LE(40, 4);
  dummyWav.write("WAVE", 8, "ascii");
  await assert.rejects(
    runtime.transcribeAudio({ audioBase64: dummyWav.toString("base64") }),
    /whisper-cpp|OpenAI or Gemini API key/i,
  );
  assert.equal(powerShellCalled, false);
});

test("APFS path helpers normalize case and NFC/NFD on darwin", () => {
  const nfc = "/Users/Owner/Café/Repo";
  const nfd = "/Users/owner/Cafe\u0301/repo/";
  assert.equal(
    normalizeHostPathForCompare(nfc, "darwin"),
    normalizeHostPathForCompare(nfd, "darwin"),
  );
  assert.equal(
    normalizeGitPathForCompare(nfc, "darwin"),
    normalizeGitPathForCompare(nfd, "darwin"),
  );
});

test("macOS ICNS and menu bar template assets exist with valid headers", async () => {
  const assetsDir = resolve(process.cwd(), "assets");
  const icns = await readFile(resolve(assetsDir, "teyrin.icns"));
  assert.equal(icns.subarray(0, 4).toString("ascii"), "icns");
  assert.equal(icns.readUInt32BE(4), icns.byteLength);

  const tray1x = await readFile(resolve(assetsDir, "teyrin-trayTemplate.png"));
  assert.equal(tray1x.subarray(1, 4).toString("ascii"), "PNG");

  const tray2x = await readFile(
    resolve(assetsDir, "teyrin-trayTemplate@2x.png"),
  );
  assert.equal(tray2x.subarray(1, 4).toString("ascii"), "PNG");
});

test("Tailscale HTTPS counts as active only for this computer's current name", () => {
  // The shape `tailscale serve status --json` printed on a Mac renamed from
  // workstation-mini to workstation-mac-mini: forwarding stayed on the old name.
  const renamed = JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "workstation-mini.tail000000.ts.net:443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:17421" } },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeStatus(renamed, 17421), [
    "workstation-mini.tail000000.ts.net",
  ]);
  assert.deepEqual(parseTailscaleServeStatus(renamed, 9999), []);
  const both = JSON.stringify({
    Web: {
      "Workstation-Mac-Mini.tail000000.ts.net:443": {
        Handlers: { "/": { Proxy: "http://localhost:17421/" } },
      },
      "other.tail000000.ts.net:8443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:17421" } },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeStatus(both, 17421), [
    "workstation-mac-mini.tail000000.ts.net",
  ]);
  assert.deepEqual(parseTailscaleServeStatus("not json", 17421), []);
});
