import assert from "node:assert/strict";
import test from "node:test";

import { LimaVmController } from "../src/main/lima-vm.js";
import {
  assertSecretsStayInternal,
  buildSafeLocalResourceEnv,
  computeSafeLocalContextTokens,
  createExternalStoragePolicy,
  ExternalStoragePolicyError,
  LocalResourceBusyError,
  LocalResourceDisposedError,
  LocalResourceManagerV1,
  parseHeavyBuildProcessList,
  parseMacOsKernelPressureLevel,
  parseMacOsMemoryPressureOutput,
  parseMacOsSwapUsageOutput,
  validateExternalStorageRoot,
  type LocalResourceStatusV1,
  type UnloadLocalModelInputV1,
} from "../src/main/local-resource-manager.js";

const GB = 1024 * 1024 * 1024;

function fixedMemoryInfo(freeGb: number, totalGb: number) {
  return () => ({
    freeBytes: Math.round(freeGb * GB),
    totalBytes: Math.round(totalGb * GB),
  });
}

test("single local model lease serializes concurrent requests and unloads prior model before switch", async () => {
  const events: string[] = [];
  const unloads: UnloadLocalModelInputV1[] = [];
  let activeCount = 0;
  let maxConcurrent = 0;

  const manager = new LocalResourceManagerV1({
    memoryInfo: fixedMemoryInfo(9, 16),
    platform: "darwin",
    unloadModel: async (input) => {
      events.push(
        `unload:start:${input.providerId}/${input.modelId}:${input.reason}`,
      );
      unloads.push(input);
      await new Promise((resolve) => setTimeout(resolve, 15));
      events.push(`unload:end:${input.providerId}/${input.modelId}`);
    },
  });

  // Acquire lease 1 immediately.
  const lease1 = await manager.acquireModelLease({
    modelId: "qwen3:8b",
    providerId: "ollama",
    reason: "chat_turn_1",
  });
  activeCount += 1;
  maxConcurrent = Math.max(maxConcurrent, activeCount);
  events.push(`acquired:${lease1.providerId}/${lease1.modelId}`);
  assert.equal(manager.getSnapshot().activeLease?.leaseId, lease1.leaseId);

  // Fire two concurrent competing requests while lease1 is still held.
  const p2 = manager
    .acquireModelLease({
      modelId: "qwen2.5-coder-7b-4bit",
      providerId: "mlx-lm",
      reason: "code_turn_2",
    })
    .then((lease) => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      events.push(`acquired:${lease.providerId}/${lease.modelId}`);
      return lease;
    });

  const p3 = manager
    .acquireModelLease({
      modelId: "qwen3:8b",
      providerId: "ollama",
      reason: "chat_turn_3",
    })
    .then((lease) => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      events.push(`acquired:${lease.providerId}/${lease.modelId}`);
      return lease;
    });

  assert.equal(manager.getSnapshot().pendingLeaseCount, 2);

  // Release lease 1 -> triggers unload of ollama/qwen3:8b before granting mlx-lm lease.
  lease1.touch();
  activeCount -= 1;
  await lease1.release();
  assert.equal(lease1.released, true);
  // Idempotent repeat release should be a no-op.
  await lease1.release();

  const lease2 = await p2;
  assert.equal(lease2.providerId, "mlx-lm");
  assert.equal(lease2.modelId, "qwen2.5-coder-7b-4bit");
  assert.equal(manager.getSnapshot().pendingLeaseCount, 1);

  // Release lease 2 -> triggers unload of mlx-lm before granting lease 3.
  activeCount -= 1;
  await lease2.release();

  const lease3 = await p3;
  assert.equal(lease3.providerId, "ollama");
  assert.equal(lease3.modelId, "qwen3:8b");
  assert.equal(manager.getSnapshot().pendingLeaseCount, 0);

  activeCount -= 1;
  await lease3.release();

  // Re-acquiring the same loaded model should NOT unload it.
  const lease4 = await manager.acquireModelLease({
    modelId: "qwen3:8b",
    providerId: "ollama",
  });
  await lease4.release();

  assert.equal(
    maxConcurrent,
    1,
    "At most one active lease may be held at once",
  );
  assert.equal(unloads.length, 2);
  assert.deepEqual(events, [
    "acquired:ollama/qwen3:8b",
    "unload:start:ollama/qwen3:8b:model_switch",
    "unload:end:ollama/qwen3:8b",
    "acquired:mlx-lm/qwen2.5-coder-7b-4bit",
    "unload:start:mlx-lm/qwen2.5-coder-7b-4bit:model_switch",
    "unload:end:mlx-lm/qwen2.5-coder-7b-4bit",
    "acquired:ollama/qwen3:8b",
  ]);

  manager.dispose();
});

test("unloadModel failure fails closed without deadlocking queue, and abort/timeout cleanly cancel waiters", async () => {
  let shouldFailUnload = true;
  const manager = new LocalResourceManagerV1({
    memoryInfo: fixedMemoryInfo(10, 16),
    platform: "darwin",
    unloadModel: async () => {
      if (shouldFailUnload) {
        throw new Error("ollama unload timed out");
      }
    },
  });

  const lease1 = await manager.acquireModelLease({
    modelId: "qwen3:8b",
    providerId: "ollama",
  });

  // Test AbortSignal cancellation while waiting.
  const abortController = new AbortController();
  const abortedPromise = manager.acquireModelLease({
    modelId: "llama3.1:8b",
    providerId: "ollama",
    signal: abortController.signal,
  });
  abortController.abort();
  await assert.rejects(abortedPromise, (err: unknown) => {
    assert.ok(err instanceof LocalResourceBusyError);
    assert.equal(err.code, "lease_aborted");
    return true;
  });

  // Test acquireTimeoutMs while waiting.
  const timedOutPromise = manager.acquireModelLease({
    acquireTimeoutMs: 25,
    modelId: "llama3.1:8b",
    providerId: "ollama",
  });
  await assert.rejects(timedOutPromise, (err: unknown) => {
    assert.ok(err instanceof LocalResourceBusyError);
    assert.equal(err.code, "lease_timeout");
    return true;
  });

  await lease1.release();

  // Model switch fails closed if prior unload throws.
  await assert.rejects(
    manager.acquireModelLease({
      modelId: "gemma3:4b",
      providerId: "ollama",
    }),
    /ollama unload timed out/u,
  );
  assert.equal(manager.getSnapshot().activeLease, null);
  assert.equal(manager.getSnapshot().loadedModel?.modelId, "qwen3:8b");

  // Once unload succeeds again, mutex is healthy and switch completes.
  shouldFailUnload = false;
  const lease2 = await manager.acquireModelLease({
    modelId: "gemma3:4b",
    providerId: "ollama",
  });
  assert.equal(lease2.modelId, "gemma3:4b");
  await lease2.release({ reason: "done", unload: true });
  assert.equal(manager.getSnapshot().loadedModel, null);

  manager.dispose();
});

test("safe local context sizing enforces 8K–16K defaults on 16GB and clamps 128K under normal/warn/critical", async () => {
  // Pure function checks on 16GB unified memory (16,384 MB).
  assert.equal(
    computeSafeLocalContextTokens({
      pressureLevel: "normal",
      requestedContextTokens: 128_000,
      totalMemoryMb: 16_384,
    }),
    16_384,
  );
  assert.equal(
    computeSafeLocalContextTokens({
      pressureLevel: "normal",
      totalMemoryMb: 16_384,
    }),
    16_384,
  );
  // Larger 9GB model on 16GB automatically tightens to 8K context.
  assert.equal(
    computeSafeLocalContextTokens({
      estimatedMemoryMb: 9_216,
      pressureLevel: "normal",
      requestedContextTokens: 128_000,
      totalMemoryMb: 16_384,
    }),
    8_192,
  );
  // Warn clamps to 8,192.
  assert.equal(
    computeSafeLocalContextTokens({
      pressureLevel: "warn",
      requestedContextTokens: 128_000,
      totalMemoryMb: 16_384,
    }),
    8_192,
  );
  assert.equal(
    computeSafeLocalContextTokens({
      pressureLevel: "warn",
      totalMemoryMb: 16_384,
    }),
    8_192,
  );
  // Critical clamps to 4,096.
  assert.equal(
    computeSafeLocalContextTokens({
      pressureLevel: "critical",
      requestedContextTokens: 128_000,
      totalMemoryMb: 16_384,
    }),
    4_096,
  );
  assert.equal(
    computeSafeLocalContextTokens({
      pressureLevel: "critical",
      totalMemoryMb: 16_384,
    }),
    4_096,
  );
  // Smaller explicit request is respected down to safe floor.
  assert.equal(
    computeSafeLocalContextTokens({
      pressureLevel: "normal",
      requestedContextTokens: 6_144,
      totalMemoryMb: 16_384,
    }),
    6_144,
  );
  assert.equal(
    computeSafeLocalContextTokens({
      pressureLevel: "normal",
      requestedContextTokens: 512,
      totalMemoryMb: 16_384,
    }),
    2_048,
  );

  // End-to-end via LocalResourceManagerV1 pressure transitions.
  let darwinFreePct = 62;
  const manager = new LocalResourceManagerV1({
    memoryInfo: fixedMemoryInfo(8, 16),
    platform: "darwin",
    runCommand: async (command) => {
      if (command === "memory_pressure") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: `System-wide memory free percentage: ${darwinFreePct}%\n`,
        };
      }
      return {
        exitCode: 0,
        stderr: "",
        stdout:
          "vm.swapusage: total = 2048.00M  used = 512.00M  free = 1536.00M  (encrypted)\n",
      };
    },
  });

  await manager.sampleMemoryPressure();
  const normalLease = await manager.acquireModelLease({
    modelId: "qwen3:8b",
    providerId: "ollama",
    requestedContextTokens: 128_000,
  });
  assert.equal(normalLease.allocatedContextTokens, 16_384);
  assert.equal(normalLease.pressureLevelAtAcquire, "normal");
  await normalLease.release();

  darwinFreePct = 24;
  const warnSample = await manager.sampleMemoryPressure();
  assert.equal(warnSample.level, "warn");
  const warnLease = await manager.acquireModelLease({
    modelId: "qwen3:8b",
    providerId: "ollama",
    requestedContextTokens: 128_000,
  });
  assert.equal(warnLease.allocatedContextTokens, 8_192);
  assert.equal(warnLease.pressureLevelAtAcquire, "warn");
  await warnLease.release();

  darwinFreePct = 10;
  const criticalSample = await manager.sampleMemoryPressure();
  assert.equal(criticalSample.level, "critical");
  const criticalLease = await manager.acquireModelLease({
    modelId: "qwen3:8b",
    providerId: "ollama",
    requestedContextTokens: 128_000,
  });
  assert.equal(criticalLease.allocatedContextTokens, 4_096);
  assert.equal(criticalLease.pressureLevelAtAcquire, "critical");
  await criticalLease.release();

  manager.dispose();
});

test("macOS memory_pressure and sysctl vm.swapusage parsers handle M/G units and trigger idle unload + Lima pause", async () => {
  assert.deepEqual(
    parseMacOsMemoryPressureOutput(
      "The system has 17179869184 (4194304 pages with a page size of 4096).\nSystem-wide memory free percentage: 64%\n",
    ),
    { explicitLevel: null, freePercent: 64, level: "normal" },
  );
  assert.deepEqual(
    parseMacOsMemoryPressureOutput("System-wide memory free percentage: 22%\n"),
    { explicitLevel: null, freePercent: 22, level: "warn" },
  );
  assert.deepEqual(
    parseMacOsMemoryPressureOutput(
      "System-wide memory free percentage: 12%\nMemory pressure level: critical\n",
    ),
    { explicitLevel: "critical", freePercent: 12, level: "critical" },
  );

  assert.deepEqual(
    parseMacOsSwapUsageOutput(
      "vm.swapusage: total = 4096.00M  used = 2512.50M  free = 1583.50M  (encrypted)",
    ),
    { freeMb: 1583.5, totalMb: 4096, usedMb: 2512.5 },
  );
  assert.deepEqual(
    parseMacOsSwapUsageOutput(
      "vm.swapusage: total = 8.00G  used = 5.25G  free = 2.75G  (encrypted)",
    ),
    { freeMb: 2816, totalMb: 8192, usedMb: 5376 },
  );

  const unloads: UnloadLocalModelInputV1[] = [];
  const limaPauseReasons: string[] = [];
  let swapOutput =
    "vm.swapusage: total = 8.00G  used = 5.25G  free = 2.75G  (encrypted)\n";

  let clockMs = Date.parse("2026-12-25T11:00:00.000Z");
  const manager = new LocalResourceManagerV1({
    memoryInfo: fixedMemoryInfo(6, 16),
    now: () => new Date(clockMs),
    pauseIdleLimaVm: async (reason) => {
      limaPauseReasons.push(reason);
      return { paused: true, reason };
    },
    platform: "darwin",
    runCommand: async (command) => {
      if (command === "memory_pressure") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: "System-wide memory free percentage: 48%\n",
        };
      }
      if (command === "sysctl") {
        return { exitCode: 0, stderr: "", stdout: swapOutput };
      }
      return { exitCode: 1, stderr: "unexpected", stdout: "" };
    },
    unloadModel: async (input) => {
      unloads.push(input);
    },
  });

  // Load a model and release it so it is resident but idle.
  const lease = await manager.acquireModelLease({
    modelId: "qwen3:8b",
    providerId: "ollama",
  });
  await lease.release();
  assert.equal(manager.getSnapshot().loadedModel?.modelId, "qwen3:8b");
  clockMs += 3 * 60_000;

  // High swap (5,376 MB > 4,096 MB threshold) escalates to critical and triggers
  // automatic idle model unload + pauseIdleLimaVm("memory_pressure").
  const sample = await manager.sampleMemoryPressure();
  assert.equal(sample.level, "critical");
  assert.equal(sample.highSwap, true);
  assert.equal(sample.swapUsedMb, 5376);
  assert.equal(unloads.length, 1);
  assert.equal(unloads[0]?.modelId, "qwen3:8b");
  assert.equal(unloads[0]?.reason, "high_swap");
  assert.deepEqual(limaPauseReasons, ["memory_pressure"]);
  assert.equal(manager.getSnapshot().loadedModel, null);
  assert.equal(manager.getSnapshot().limaPaused, true);

  // When a lease IS actively held, critical memory pressure does NOT interrupt it
  // mid-generation, while still pausing idle Lima VM.
  swapOutput =
    "vm.swapusage: total = 6.00G  used = 4.50G  free = 1.50G  (encrypted)\n";
  const activeLease = await manager.acquireModelLease({
    modelId: "qwen3:4b",
    providerId: "ollama",
  });
  await manager.sampleMemoryPressure();
  assert.equal(unloads.length, 1, "Active lease must not be unloaded mid-turn");
  assert.equal(manager.getSnapshot().activeLease?.leaseId, activeLease.leaseId);
  assert.equal(limaPauseReasons.length, 2);
  await activeLease.release();

  manager.dispose();
});

test("Windows/Linux memory-ratio sampling classifies normal/warn/critical without OS command calls", async () => {
  let commandCalled = false;
  let freeGb = 8;

  const manager = new LocalResourceManagerV1({
    memoryInfo: () => ({ freeBytes: freeGb * GB, totalBytes: 16 * GB }),
    platform: "win32",
    runCommand: async () => {
      commandCalled = true;
      return { exitCode: 0, stderr: "", stdout: "" };
    },
  });

  const normal = await manager.sampleMemoryPressure();
  assert.equal(normal.level, "normal");
  assert.equal(normal.source, "os_memory_ratio");
  assert.equal(commandCalled, false);

  freeGb = 2.5;
  const warn = await manager.sampleMemoryPressure();
  assert.equal(warn.level, "warn");

  freeGb = 0.8;
  const critical = await manager.sampleMemoryPressure();
  assert.equal(critical.level, "critical");

  manager.dispose();
});

test("heavy build detection recognizes Xcode, Android emulator, Gradle, and clang++ bursts", async () => {
  const samplePs = [
    "101 node /usr/local/bin/node server.js",
    "102 gnome-terminal /usr/bin/gnome-terminal",
    "201 xcodebuild /usr/bin/xcodebuild -workspace App.xcworkspace -scheme App build",
    "202 swift-frontend /Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swift-frontend -c Main.swift",
    "301 qemu-system-aarch64 /Users/owner/Library/Android/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd Pixel_8",
    "302 emulator /Users/owner/Library/Android/sdk/emulator/emulator -avd Pixel_8",
    "401 java /opt/homebrew/opt/openjdk/bin/java -Xmx4g org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.10",
    "501 clang++ /usr/bin/clang++ -O2 file1.cpp",
  ].join("\n");

  // Single clang++ should NOT trigger burst at default threshold=2.
  const withoutBurst = parseHeavyBuildProcessList(samplePs);
  assert.deepEqual(
    withoutBurst.map((item) => item.matcher),
    [
      "xcodebuild",
      "swift-frontend",
      "qemu-system",
      "android_emulator",
      "gradle",
    ],
  );
  assert.equal(withoutBurst[0]?.kind, "xcode");
  assert.equal(withoutBurst[2]?.kind, "android_emulator");
  assert.equal(withoutBurst[4]?.kind, "gradle");

  // Two clang++ processes trigger clang++ burst detection.
  const withBurstPs = `${samplePs}\n502 clang++ /usr/bin/clang++ -O2 file2.cpp\n`;
  const manager = new LocalResourceManagerV1({
    platform: "darwin",
    runCommand: async () => ({ exitCode: 0, stderr: "", stdout: withBurstPs }),
  });
  const detected = await manager.detectHeavyBuildProcesses();
  assert.equal(detected.filter((item) => item.matcher === "clang++").length, 2);
  manager.dispose();
});

test("prepareForHeavyBuild unloads local model, pauses idle Lima VM, respects active Lima commands, and guards leases", async () => {
  const limaCommands: string[][] = [];
  let vmRunning = true;
  const limaController = new LimaVmController({
    instanceName: "teyrin-sandbox",
    limactlPath: "limactl",
    runCommand: async (_cmd, args) => {
      limaCommands.push([...args]);
      if (args[0] === "list") {
        return {
          exitCode: 0,
          output: JSON.stringify({
            name: "teyrin-sandbox",
            status: vmRunning ? "Running" : "Stopped",
          }),
        };
      }
      if (args[0] === "stop") {
        vmRunning = false;
        return { exitCode: 0, output: "" };
      }
      return { exitCode: 0, output: "" };
    },
  });

  assert.equal(await limaController.isVmRunning(), true);

  const unloads: UnloadLocalModelInputV1[] = [];
  const manager = new LocalResourceManagerV1({
    limaController,
    memoryInfo: fixedMemoryInfo(8, 16),
    platform: "darwin",
    unloadModel: async (input) => {
      unloads.push(input);
    },
  });

  // Load a local model and leave it idle.
  const lease = await manager.acquireModelLease({
    modelId: "qwen2.5-coder:7b",
    providerId: "ollama",
  });
  await lease.release();

  // Case 1: prepareForHeavyBuild("xcode") unloads local model AND pauses idle Lima VM.
  const xcodeGuard = await manager.prepareForHeavyBuild({
    kind: "xcode",
    label: "TeyrinIOS.xcodeproj",
  });
  assert.deepEqual(xcodeGuard.unloadedModel, {
    modelId: "qwen2.5-coder:7b",
    providerId: "ollama",
  });
  assert.equal(unloads.length, 1);
  assert.equal(unloads[0]?.reason, "heavy_build:xcode");
  assert.equal(xcodeGuard.limaPaused, true);
  assert.equal(vmRunning, false);
  assert.equal(
    limaCommands.some(
      (args) => args[0] === "stop" && args[1] === "teyrin-sandbox",
    ),
    true,
  );
  assert.equal(manager.getSnapshot().heavyBuildActive, true);

  // While build guard is active, immediate lease acquisition fails clearly.
  await assert.rejects(
    manager.acquireModelLease({
      modelId: "qwen2.5-coder:7b",
      providerId: "ollama",
    }),
    (err: unknown) => {
      assert.ok(err instanceof LocalResourceBusyError);
      assert.equal(err.code, "heavy_build_active");
      assert.match(err.message, /TeyrinIOS\.xcodeproj/u);
      return true;
    },
  );

  // A caller that opts to wait for heavy build resumes as soon as releaseBuildGuard() runs.
  const waitingLeasePromise = manager.acquireModelLease({
    modelId: "qwen2.5-coder:7b",
    providerId: "ollama",
    waitForHeavyBuildMs: 500,
  });
  setTimeout(() => xcodeGuard.releaseBuildGuard(), 20);
  const resumedLease = await waitingLeasePromise;
  assert.equal(xcodeGuard.released, true);
  assert.equal(resumedLease.modelId, "qwen2.5-coder:7b");
  await resumedLease.release();

  // Case 2: Lima VM has an ACTIVE coding sandbox command -> prepareForHeavyBuild("android_emulator")
  // must unload local model but NOT kill the active Lima command unless force: true!
  vmRunning = true;
  const stopCountBefore = limaCommands.filter((a) => a[0] === "stop").length;
  limaController.beginOperation();

  const androidGuard = await manager.prepareForHeavyBuild({
    kind: "android_emulator",
    label: "Pixel_8_API_35",
  });
  assert.equal(unloads.length, 2);
  assert.equal(unloads[1]?.reason, "heavy_build:android_emulator");
  assert.equal(androidGuard.limaPaused, false);
  assert.equal(androidGuard.limaSkippedReason, "active_operations");
  assert.equal(
    limaCommands.filter((a) => a[0] === "stop").length,
    stopCountBefore,
    "Active Lima sandbox command must not be killed without force: true",
  );
  androidGuard.releaseBuildGuard();

  // With force: true, Lima VM IS stopped even while operations are active.
  const forcedGuard = await manager.prepareForHeavyBuild({
    force: true,
    kind: "android_emulator",
  });
  assert.equal(forcedGuard.limaPaused, true);
  assert.equal(
    limaCommands.filter((a) => a[0] === "stop").length,
    stopCountBefore + 1,
  );
  forcedGuard.releaseBuildGuard();

  // When VM is already stopped, pauseIdleVm reports not_running without extra stop calls.
  limaController.endOperation();
  const notRunningResult = await limaController.pauseIdleVm("check");
  assert.equal(notRunningResult.paused, false);
  assert.equal(notRunningResult.skippedReason, "not_running");

  limaController.dispose(false);
  manager.dispose();
});

test("external-SSD storage policy validates macOS/Windows paths and strictly keeps secrets/DB/app internal", () => {
  // macOS valid external SSD volume
  const macValid = validateExternalStorageRoot("/Volumes/TeyrinSSD/teyrin", {
    internalAppPath: "/Applications/Teyrin.app",
    internalUserDataPath: "/Users/owner/Library/Application Support/Teyrin",
    platform: "darwin",
  });
  assert.equal(macValid.valid, true);
  assert.equal(macValid.normalizedPath, "/Volumes/TeyrinSSD/teyrin");

  // macOS rejections: internal boot volume, /Users, /Volumes root, traversal
  assert.equal(
    validateExternalStorageRoot("/Users/owner/Models", { platform: "darwin" })
      .valid,
    false,
  );
  assert.equal(
    validateExternalStorageRoot("/Volumes/Macintosh HD/Models", {
      platform: "darwin",
    }).valid,
    false,
  );
  assert.equal(
    validateExternalStorageRoot("/Volumes", { platform: "darwin" }).valid,
    false,
  );
  assert.equal(
    validateExternalStorageRoot("/Volumes/TeyrinSSD/../../Users/owner", {
      platform: "darwin",
    }).valid,
    false,
  );

  // Windows valid secondary drive vs rejected system drive / UNC
  const winPolicy = createExternalStoragePolicy({
    externalRootPath: "D:\\TeyrinExternal",
    internalAppPath: "C:\\Program Files\\Teyrin",
    internalUserDataPath: "C:\\Users\\owner\\AppData\\Roaming\\Teyrin",
    platform: "win32",
    systemDrive: "C:",
  });
  assert.equal(winPolicy.enabled, true);
  assert.equal(winPolicy.modelsPath, "D:\\TeyrinExternal\\models");
  assert.equal(winPolicy.repositoriesPath, "D:\\TeyrinExternal\\repositories");

  assert.equal(
    validateExternalStorageRoot("C:\\TeyrinExternal", {
      platform: "win32",
      systemDrive: "C:",
    }).valid,
    false,
  );
  assert.equal(
    validateExternalStorageRoot("\\\\fileserver\\share\\models", {
      platform: "win32",
      systemDrive: "C:",
    }).valid,
    false,
  );

  // Internal-secrets invariant: passes for internal paths on macOS & Windows.
  const macVaultFile =
    "/Users/owner/Library/Application Support/Teyrin/safe-storage.bin";
  const winVaultFile = "C:\\Users\\owner\\AppData\\Roaming\\Teyrin\\vault.enc";
  assert.doesNotThrow(() =>
    assertSecretsStayInternal(
      {
        appBinaryPath: "/Applications/Teyrin.app",
        secretsPath: macVaultFile,
        sqliteDbPath:
          "/Users/owner/Library/Application Support/Teyrin/founder.sqlite",
        userDataPath: "/Users/owner/Library/Application Support/Teyrin",
      },
      {
        externalRootPath: "/Volumes/TeyrinSSD/teyrin",
        platform: "darwin",
      },
    ),
  );
  assert.doesNotThrow(() =>
    assertSecretsStayInternal(
      {
        appBinaryPath: "C:\\Program Files\\Teyrin\\Teyrin.exe",
        secretsPath: winVaultFile,
        sqliteDbPath:
          "C:\\Users\\owner\\AppData\\Roaming\\Teyrin\\founder.sqlite",
        userDataPath: "C:\\Users\\owner\\AppData\\Roaming\\Teyrin",
      },
      {
        externalRootPath: "D:\\TeyrinExternal",
        platform: "win32",
        systemDrive: "C:",
      },
    ),
  );

  // Internal-secrets invariant: strictly rejects placing secrets, SQLite, userData, or app on external SSD.
  const externalVaultFile = "/Volumes/TeyrinSSD/vault.enc";
  assert.throws(
    () =>
      assertSecretsStayInternal(
        { secretsPath: externalVaultFile },
        { externalRootPath: "/Volumes/TeyrinSSD", platform: "darwin" },
      ),
    (err: unknown) =>
      err instanceof ExternalStoragePolicyError &&
      err.code === "internal_path_on_external_storage",
  );
  assert.throws(
    () =>
      assertSecretsStayInternal(
        { sqliteDbPath: "D:\\TeyrinExternal\\founder.sqlite" },
        {
          externalRootPath: "D:\\TeyrinExternal",
          platform: "win32",
          systemDrive: "C:",
        },
      ),
    (err: unknown) =>
      err instanceof ExternalStoragePolicyError &&
      err.code === "internal_path_on_external_storage",
  );

  // Via LocalResourceManagerV1 instance
  const manager = new LocalResourceManagerV1({
    externalStorage: {
      externalRootPath: "/Volumes/TeyrinSSD/workspace",
      internalAppPath: "/Applications/Teyrin.app",
      internalUserDataPath: "/Users/owner/Library/Application Support/Teyrin",
    },
    platform: "darwin",
  });
  assert.equal(
    manager.getExternalStoragePolicy().modelsPath,
    "/Volumes/TeyrinSSD/workspace/models",
  );
  assert.throws(
    () =>
      manager.assertSecretsStayInternal({
        userDataPath: "/Volumes/TeyrinSSD/workspace/userData",
      }),
    ExternalStoragePolicyError,
  );
  manager.setExternalStorageRoot(null);
  assert.equal(manager.getExternalStoragePolicy().enabled, false);
  manager.dispose();
});

test("snapshot, subscribe isolation, periodic monitoring, safe env, and dispose lifecycle", async () => {
  const safeEnv = buildSafeLocalResourceEnv({
    ANTHROPIC_API_KEY: "dummy-key",
    HOME: "/Users/owner",
    OPENAI_API_KEY: "dummy-key",
    PATH: "/usr/bin:/bin",
  });
  assert.equal(safeEnv["OPENAI_API_KEY"], undefined);
  assert.equal(safeEnv["ANTHROPIC_API_KEY"], undefined);
  assert.equal(safeEnv["PATH"], "/usr/bin:/bin");

  let sampleCount = 0;
  const manager = new LocalResourceManagerV1({
    memoryInfo: fixedMemoryInfo(10, 16),
    platform: "darwin",
    runCommand: async (command) => {
      if (command === "memory_pressure") {
        sampleCount += 1;
        return {
          exitCode: 0,
          stderr: "",
          stdout: "System-wide memory free percentage: 58%\n",
        };
      }
      return {
        exitCode: 0,
        stderr: "",
        stdout:
          "vm.swapusage: total = 1024.00M  used = 128.00M  free = 896.00M\n",
      };
    },
  });

  const snapshots: LocalResourceStatusV1[] = [];
  const unsubscribeThrowing = manager.subscribe(() => {
    throw new Error("subscriber bug must not crash manager");
  });
  const unsubscribe = manager.subscribe((snapshot) => {
    snapshots.push(snapshot);
  });

  manager.startMonitoring(55);
  assert.equal(manager.getSnapshot().monitoringActive, true);
  await new Promise((resolve) => setTimeout(resolve, 140));
  assert.ok(
    sampleCount >= 1,
    "Periodic monitor should invoke pressure sampling",
  );
  manager.stopMonitoring();
  assert.equal(manager.getSnapshot().monitoringActive, false);

  const lease1 = await manager.acquireModelLease({
    modelId: "qwen3:8b",
    providerId: "ollama",
  });
  const queued = manager.acquireModelLease({
    modelId: "qwen3:4b",
    providerId: "ollama",
  });

  // Snapshot is clean JSON-serializable.
  const snap = manager.getSnapshot();
  assert.equal(snap.schemaVersion, 1);
  assert.equal(
    JSON.parse(JSON.stringify(snap)).activeLease.modelId,
    "qwen3:8b",
  );
  assert.ok(snapshots.length > 0);

  unsubscribeThrowing();
  unsubscribe();

  // Dispose rejects queued waiters and prevents new leases.
  manager.dispose();
  await assert.rejects(queued, LocalResourceDisposedError);
  await assert.rejects(
    manager.acquireModelLease({ modelId: "qwen3:8b", providerId: "ollama" }),
    LocalResourceDisposedError,
  );
  assert.equal(manager.getSnapshot().disposed, true);
  await lease1.release();
});

test("old swap on a Mac whose kernel says memory is fine does not shrink or unload the model in use", async () => {
  // The state of a 16 GB Mac that ran a 9B model slowly: 5 GB of leftover swap.
  let kernelLevel = 1;
  let nowMs = Date.parse("2026-12-25T11:00:00.000Z");
  const unloads: UnloadLocalModelInputV1[] = [];
  const manager = new LocalResourceManagerV1({
    memoryInfo: fixedMemoryInfo(2, 16),
    now: () => new Date(nowMs),
    platform: "darwin",
    runCommand: async (command) => ({
      exitCode: 0,
      stderr: "",
      stdout:
        command === "memory_pressure"
          ? "System-wide memory free percentage: 25%\n"
          : `vm.swapusage: total = 6144.00M  used = 4973.12M  free = 1170.88M  (encrypted)\nkern.memorystatus_vm_pressure_level: ${kernelLevel}\n`,
    }),
    unloadModel: async (input) => {
      unloads.push(input);
    },
  });
  const step = async () => {
    const lease = await manager.acquireModelLease({
      modelId: "qwen3.5:9b",
      providerId: "ollama",
    });
    await lease.release();
    return lease.allocatedContextTokens;
  };

  await step();
  const sample = await manager.sampleMemoryPressure();
  assert.equal(sample.level, "normal");
  assert.equal(sample.highSwap, false);
  assert.equal(sample.swapUsedMb, 4973.12);
  assert.equal(await step(), 16_384);

  // A real shortage still limits the chat, but a job's own model stays loaded
  // between its steps and goes once the job has stopped using it.
  kernelLevel = 4;
  assert.equal((await manager.sampleMemoryPressure()).level, "critical");
  assert.equal(await step(), 4_096);
  nowMs += 60_000;
  await manager.sampleMemoryPressure();
  assert.equal(unloads.length, 0);
  nowMs += 61_000;
  await manager.sampleMemoryPressure();
  assert.deepEqual(
    unloads.map(({ modelId }) => modelId),
    ["qwen3.5:9b"],
  );
  manager.dispose();
});

test("macOS kernel pressure level is read, and anything else is left to the older checks", () => {
  const read = (value: string) =>
    parseMacOsKernelPressureLevel(
      `vm.swapusage: total = 0.00M\nkern.memorystatus_vm_pressure_level: ${value}\n`,
    );
  assert.equal(read("1"), "normal");
  assert.equal(read("2"), "warn");
  assert.equal(read("4"), "critical");
  assert.equal(read("3"), null);
  assert.equal(parseMacOsKernelPressureLevel("vm.swapusage: total = 1M"), null);
});
