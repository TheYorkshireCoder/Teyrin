import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import {
  buildImportExcludes,
  formatOversizedImportError,
  IMPORT_EXCLUDES,
  killSandboxProcessGroup,
  matchesSimpleExclude,
  MAX_IMPORT_BYTES,
  spawnBoundedSandboxCommand,
  type CodeImportProgressV1,
  type CodeSandboxV1,
  type SandboxProcessHandleV1,
  type SandboxRunOptionsV1,
} from "./code-sandbox.js";
import { buildHostCommandEnv } from "./host-command-runner.js";
import { teyrinLoopbackPorts } from "./teyrin-loopback-ports.js";

const SEATBELT = "/usr/bin/sandbox-exec";
const TOOLCHAIN_DIRS = [
  ".nvm/versions/node",
  ".cargo/bin",
  ".rustup/toolchains",
  ".pyenv/versions",
  ".volta/tools/image/node",
  ".local/share/fnm/node-versions",
];
const SYSTEM_TOOLCHAIN_DIRS = [
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Library/Apple",
  "/Library/Developer",
  "/opt/homebrew",
  "/private/etc",
];
const COMPATIBILITY_COMMANDS = [
  'base64() { if [ "$1" = -w0 ]; then shift; if [ "$1" = -- ]; then shift; fi; if [ $# -gt 0 ]; then /usr/bin/base64 < "$1"; else /usr/bin/base64; fi | /usr/bin/tr -d \'\\n\'; else /usr/bin/base64 "$@"; fi; }',
  'realpath() { if [ "$1" = -e ]; then shift; fi; [ "$1" = -- ] && shift; [ -e "$1" ] && /usr/bin/perl -MCwd=abs_path -e \'my $p = abs_path(shift); defined $p or exit 1; print "$p\\n"\' -- "$1"; }',
  'dd() { local arg; local -a args; for arg in "$@"; do [ "$arg" = status=none ] || args+=("$arg"); done; /bin/dd "${args[@]}"; }',
  'sha256sum() { /usr/bin/shasum -a 256 "$@"; }',
].join("\n");

interface Locations {
  readonly data: string;
  readonly home: string;
  readonly temporary: string;
  readonly pythonEnvironment?: string;
}

function literal(path: string): string {
  return JSON.stringify(path);
}

export function seatbeltProfile(
  locations: Locations,
  toolchains: readonly string[],
  network: boolean,
  blockedLoopbackPorts: readonly number[] = [],
): string {
  const ancestors = new Set<string>();
  for (const path of [
    locations.data,
    locations.home,
    locations.temporary,
    ...(locations.pythonEnvironment ? [locations.pythonEnvironment] : []),
    ...SYSTEM_TOOLCHAIN_DIRS,
    ...toolchains,
  ]) {
    for (
      let parent = dirname(path);
      parent !== dirname(parent);
      parent = dirname(parent)
    ) {
      ancestors.add(parent);
    }
  }
  return [
    "(version 1)",
    "(deny default)",
    '(import "dyld-support.sb")',
    "(allow process-exec process-fork sysctl-read)",
    // Keep forked children in the dedicated group that Stop and timeouts kill.
    "(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid))",
    "(allow signal (target self))",
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.opendirectoryd.libinfo"))',
    '(allow file-read-metadata (literal "/") (literal "/private") (literal "/private/var") (literal "/private/var/select") (literal "/var") (literal "/tmp") (literal "/dev"))',
    ...[...ancestors].map(
      (path) => `(allow file-read-metadata (literal ${literal(path)}))`,
    ),
    '(allow file-read* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/private/var/select/sh"))',
    '(allow file-write* (literal "/dev/null"))',
    ...[...SYSTEM_TOOLCHAIN_DIRS, ...toolchains].map(
      (path) =>
        `(allow file-read* file-map-executable (subpath ${literal(path)}))`,
    ),
    ...[locations.data, locations.home, locations.temporary].map(
      (path) =>
        `(allow file-read* file-write* file-map-executable (subpath ${literal(path)}))`,
    ),
    ...(locations.pythonEnvironment
      ? [
          `(allow file-read* file-map-executable (subpath ${literal(locations.pythonEnvironment)}))`,
          ...(network
            ? [
                `(allow file-write* (subpath ${literal(locations.pythonEnvironment)}))`,
              ]
            : []),
        ]
      : []),
    ...(network
      ? [
          '(allow mach-lookup (global-name "com.apple.mDNSResponder"))',
          '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
          "(allow network-outbound (remote tcp) (remote udp))",
          '(allow network-inbound network-bind (local ip "localhost:*"))',
          // Network approval is for the internet and the command's own local
          // servers, never for Teyrin's own loopback services. Later rules win.
          // macOS Seatbelt only accepts `*` or `localhost` as the host in
          // `(remote ip "...")` (which covers loopback 127.0.0.1, ::1 and 0.0.0.0).
          ...blockedLoopbackPorts
            .filter(
              (port) => Number.isInteger(port) && port > 0 && port < 65_536,
            )
            .map(
              (port) =>
                `(deny network-outbound (remote ip "localhost:${port}"))`,
            ),
        ]
      : []),
  ].join("\n");
}

function workspaceId(id: string): string {
  if (!/^ws_[a-zA-Z0-9_-]{1,80}$/u.test(id)) {
    throw new Error("Invalid sandbox workspace ID.");
  }
  return id;
}

function relativeParts(path: string): string[] {
  if (path === ".") return [];
  const parts = path.split("/");
  if (
    isAbsolute(path) ||
    path.includes("\\") ||
    parts.some(
      (part) =>
        part === "" || part === "." || part === ".." || part.includes("\0"),
    )
  ) {
    throw new Error("Expected a path relative to the workspace.");
  }
  return parts;
}

async function directory(path: string, create: boolean): Promise<void> {
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("Sandbox directory must be a real directory.");
  }
}

async function ensureRelativeDirectory(
  root: string,
  parts: readonly string[],
): Promise<string> {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    await directory(path, true);
  }
  return path;
}

function inside(root: string, path: string): boolean {
  const offset = relative(root, path);
  return (
    offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
  );
}

async function regularCopies(input: {
  readonly source: string;
  readonly destination: string;
  readonly excludes: readonly string[];
  readonly paths?: readonly string[];
  readonly onProgress?: (progress: CodeImportProgressV1) => void;
}): Promise<void> {
  const files = new Map<string, number>();
  const directories = new Set<string>();
  let total = 0;
  const scan = async (parts: readonly string[]): Promise<void> => {
    const name = parts.at(-1);
    const key = parts.join("/");
    if (name && matchesSimpleExclude(name, key, input.excludes)) return;
    const path = join(input.source, ...parts);
    const info = await lstat(path);
    if (info.isDirectory()) {
      directories.add(key);
      for (const entry of await readdir(path)) await scan([...parts, entry]);
    } else if (info.isFile() && !files.has(key)) {
      total += info.size;
      if (total > MAX_IMPORT_BYTES) {
        throw new Error(
          formatOversizedImportError(input.source, input.excludes),
        );
      }
      files.set(key, info.size);
    }
  };
  for (const path of input.paths ?? ["."]) {
    const parts = relativeParts(path);
    // Check every ancestor of a specifically selected export path. A
    // workspace-created link must never make the main process read its target.
    let current = input.source;
    let excluded = false;
    for (const [index, part] of parts.slice(0, -1).entries()) {
      if (
        matchesSimpleExclude(
          part,
          parts.slice(0, index + 1).join("/"),
          input.excludes,
        )
      ) {
        excluded = true;
        break;
      }
      current = join(current, part);
      await directory(current, false);
    }
    if (!excluded) await scan(parts);
  }
  for (const path of directories) {
    await ensureRelativeDirectory(
      input.destination,
      path ? path.split("/") : [],
    );
  }
  let copied = 0;
  for (const [path, size] of files) {
    const parts = path.split("/");
    const name = parts.pop()!;
    const targetDir = await ensureRelativeDirectory(input.destination, parts);
    // Replace by rename rather than writing through a destination symlink or
    // hard link. A temporary directory on the destination volume keeps it atomic.
    const staging = await mkdtemp(join(targetDir, ".teyrin-copy-"));
    try {
      const staged = join(staging, "file");
      await copyFile(join(input.source, path), staged, constants.COPYFILE_EXCL);
      await rename(staged, join(targetDir, name));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    copied += size;
    input.onProgress?.({ phase: "copying", bytesCopied: copied });
  }
}

async function seedSandboxCorepackHome(
  ownerCorepackHome: string | undefined,
  sandboxCorepackHome: string,
): Promise<void> {
  const v1Dest = join(sandboxCorepackHome, "v1");
  await mkdir(v1Dest, { recursive: true, mode: 0o700 });
  if (!ownerCorepackHome) return;

  await copyFile(
    join(ownerCorepackHome, "lastKnownGood.json"),
    join(sandboxCorepackHome, "lastKnownGood.json"),
    constants.COPYFILE_EXCL,
  ).catch(() => undefined);

  const v1Src = join(ownerCorepackHome, "v1");
  const managers = await readdir(v1Src, { withFileTypes: true }).catch(
    () => [],
  );
  for (const manager of managers) {
    if (!manager.isDirectory()) continue;
    const managerSrc = join(v1Src, manager.name);
    const managerDest = join(v1Dest, manager.name);
    await mkdir(managerDest, { recursive: true, mode: 0o700 });
    const versions = await readdir(managerSrc, { withFileTypes: true }).catch(
      () => [],
    );
    for (const version of versions) {
      if (!version.isDirectory() && !version.isSymbolicLink()) continue;
      await symlink(
        join(managerSrc, version.name),
        join(managerDest, version.name),
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
  }
}

export class SeatbeltCodeSandbox implements CodeSandboxV1 {
  readonly #linux: boolean;
  readonly #root: string;
  readonly #running = new Map<string, number>();
  readonly #maintenance = new Set<string>();
  readonly #processes = new Set<number>();
  readonly #lifetime = new AbortController();

  constructor(
    root = join(
      homedir(),
      ...(process.platform === "linux"
        ? [".config"]
        : ["Library", "Application Support"]),
      "@teyrin",
      "desktop",
      "code-workspaces",
    ),
    platform: NodeJS.Platform = process.platform,
  ) {
    this.#root = resolve(root);
    this.#linux = platform === "linux";
  }

  workspacePath(id: string): string {
    return join(this.#root, workspaceId(id));
  }

  async #locations(id: string, create: boolean): Promise<Locations> {
    await mkdir(this.#root, { recursive: true, mode: 0o700 });
    await directory(this.#root, false);
    const root = await realpath(this.#root);
    const data = join(root, id);
    const state = join(root, ".runtime");
    await directory(state, true);
    const ownedState = join(state, id);
    await directory(ownedState, true);
    const home = join(ownedState, "home");
    const temporary = join(ownedState, "tmp");
    await directory(data, create).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      throw new Error(
        "This workspace has no native sandbox copy. Reopen the original folder as a new sandbox workspace. Existing Lima data is still in the VM.",
      );
    });
    await directory(home, true);
    await directory(temporary, true);
    return { data, home, temporary };
  }

  async #reserved<T>(id: string, task: () => Promise<T>): Promise<T> {
    if (this.#maintenance.has(id) || this.#running.has(id)) {
      throw new Error(
        "Stop running processes in this workspace before copying or removing files.",
      );
    }
    this.#maintenance.add(id);
    try {
      return await task();
    } finally {
      this.#maintenance.delete(id);
    }
  }

  #start(id: string): () => void {
    if (this.#lifetime.signal.aborted)
      throw new Error("The code sandbox is closed.");
    if (this.#maintenance.has(id))
      throw new Error("This workspace is busy copying files.");
    this.#running.set(id, (this.#running.get(id) ?? 0) + 1);
    return () => {
      const remaining = (this.#running.get(id) ?? 1) - 1;
      if (remaining > 0) this.#running.set(id, remaining);
      else this.#running.delete(id);
    };
  }

  async #launchOptions(
    locations: Locations,
    network: boolean,
    dependencyPath?: string,
  ) {
    const linux = this.#linux
      ? await import("@teyrin/model-fabric")
      : undefined;
    // Never import the owner's shell configuration, agent sockets, proxy
    // credentials, or arbitrary host environment values into the sandbox.
    const ownerHome = await realpath(homedir());
    const tools = (
      await Promise.all(
        TOOLCHAIN_DIRS.map(async (directory) => {
          const expected = join(ownerHome, directory);
          const actual = await realpath(expected).catch(() => undefined);
          return actual === expected ? actual : undefined;
        }),
      )
    ).filter((path): path is string => path !== undefined);
    const homebrew = this.#linux
      ? "/home/linuxbrew/.linuxbrew"
      : "/opt/homebrew";
    const path = [
      `${homebrew}/bin`,
      `${homebrew}/sbin`,
      "/usr/local/bin",
      ...tools.filter((path) => path.endsWith("/bin")),
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ];
    // Resolve PATH entries (Homebrew/nvm commonly use symlinks). Do not
    // grant an environment-selected path or the owner's general home tree.
    const approvedTools = [...tools, ...(this.#linux ? [homebrew] : [])];
    if (dependencyPath) approvedTools.push(dependencyPath);
    if (locations.pythonEnvironment) {
      const managedPython = join(ownerHome, ".local", "share", "uv", "python");
      if (
        (await realpath(managedPython).catch(() => undefined)) === managedPython
      ) {
        const versions = (await readdir(managedPython, { withFileTypes: true }))
          .filter(
            (entry) =>
              entry.isDirectory() &&
              /^cpython-\d+\.\d+\.\d+-(?:macos-(?:aarch64|x86_64)-none|linux-(?:aarch64|x86_64)-gnu)$/u.test(
                entry.name,
              ),
          )
          .map(({ name }) => name)
          .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
        const installedBins: string[] = [];
        for (const version of versions) {
          const installation = join(managedPython, version);
          const bin = join(installation, "bin");
          if ((await realpath(bin).catch(() => undefined)) === bin) {
            approvedTools.push(installation);
            installedBins.push(bin);
          }
        }
        path.unshift(...installedBins);
      }
    }
    // Corepack's installed package managers are read-only toolchain inputs,
    // while COREPACK_HOME itself stays inside the writable sandbox HOME so
    // Corepack can create temporary lock/staging folders without EPERM.
    const ownerCorepackHome = join(ownerHome, ".cache", "node", "corepack");
    const hasOwnerCorepack =
      (await realpath(ownerCorepackHome).catch(() => undefined)) ===
      ownerCorepackHome;
    if (hasOwnerCorepack) approvedTools.push(ownerCorepackHome);
    const sandboxCacheHome = join(locations.home, ".cache");
    const sandboxCorepackHome = join(sandboxCacheHome, "node", "corepack");
    const sandboxNpmCache = join(sandboxCacheHome, "npm");
    await mkdir(sandboxNpmCache, { recursive: true, mode: 0o700 });
    await seedSandboxCorepackHome(
      hasOwnerCorepack ? ownerCorepackHome : undefined,
      sandboxCorepackHome,
    );
    let developerDirectory: string | undefined;
    for (const candidate of this.#linux
      ? []
      : [
          "/usr/local/bin",
          "/Applications/Xcode.app/Contents/Developer",
          "/Library/Developer/CommandLineTools",
        ]) {
      const resolved = await realpath(candidate).catch(() => undefined);
      if (
        resolved?.startsWith("/usr/local/") ||
        resolved?.startsWith("/Applications/Xcode") ||
        resolved === "/Library/Developer/CommandLineTools"
      ) {
        approvedTools.push(resolved);
        if (resolved === "/Applications/Xcode.app/Contents/Developer") {
          approvedTools.push(
            "/Applications/Xcode.app/Contents",
            "/Library/Preferences/com.apple.dt.Xcode.plist",
          );
        }
        if (candidate !== "/usr/local/bin") developerDirectory ??= resolved;
      }
    }
    for (const toolRoot of tools) {
      if (toolRoot.endsWith("/bin")) continue;
      const versions = (await readdir(toolRoot, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && /^v?\d/u.test(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      const latest = versions[0];
      if (!latest) continue;
      const bin = await realpath(
        join(
          toolRoot,
          latest,
          ...(toolRoot.endsWith("/fnm/node-versions") ? ["installation"] : []),
          "bin",
        ),
      ).catch(() => undefined);
      if (bin && inside(toolRoot, bin)) path.unshift(bin);
    }
    return {
      cwd: locations.data,
      env: buildHostCommandEnv({
        HOME: locations.home,
        TMPDIR: locations.temporary,
        PATH: path.join(":"),
        LANG: this.#linux ? "C.UTF-8" : "en_US.UTF-8",
        TERM: "dumb",
        GIT_CONFIG_NOSYSTEM: "1",
        // Running a test should not leave files behind in the project.
        PYTHONDONTWRITEBYTECODE: "1",
        ...(developerDirectory ? { DEVELOPER_DIR: developerDirectory } : {}),
        ...(!network
          ? {
              CI: "true",
              COREPACK_ENABLE_NETWORK: "0",
              COREPACK_DEFAULT_TO_LATEST: "0",
              npm_config_offline: "true",
              npm_config_fetch_retries: "0",
              // A verifier must check the tree it was given, not reinstall it.
              pnpm_config_verify_deps_before_run: "false",
            }
          : {}),
        COREPACK_HOME: sandboxCorepackHome,
        XDG_CACHE_HOME: sandboxCacheHome,
        npm_config_cache: sandboxNpmCache,
        ...(locations.pythonEnvironment
          ? {
              UV_PROJECT_ENVIRONMENT: join(locations.pythonEnvironment, "venv"),
              UV_PYTHON_INSTALL_DIR: join(
                locations.pythonEnvironment,
                "python",
              ),
              UV_NO_CONFIG: "1",
              ...(network
                ? {
                    UV_CACHE_DIR: join(locations.pythonEnvironment, "cache"),
                    UV_CONCURRENT_DOWNLOADS: "4",
                  }
                : {}),
            }
          : {}),
      }),
      missing:
        linux?.LINUX_SANDBOX_MISSING ??
        "The macOS Seatbelt sandbox is unavailable.",
      /** The program and arguments that run a shell inside the limits. */
      shell: (args: readonly string[]) =>
        linux
          ? linux.linuxContainmentInvocation({
              args,
              blockedLoopbackPorts: teyrinLoopbackPorts(),
              command: "/bin/bash",
              cwd: locations.data,
              network,
              readOnly: [
                ...approvedTools,
                ...(locations.pythonEnvironment && !network
                  ? [locations.pythonEnvironment]
                  : []),
              ],
              writable: [
                ...(locations.pythonEnvironment && network
                  ? [locations.pythonEnvironment]
                  : []),
                locations.home,
                locations.temporary,
                locations.data,
              ],
            })
          : {
              args: [
                "-p",
                seatbeltProfile(
                  locations,
                  approvedTools,
                  network,
                  teyrinLoopbackPorts(),
                ),
                "/bin/bash",
                ...args,
              ],
              command: SEATBELT,
            },
    };
  }

  #script(script: string): readonly string[] {
    return [
      "--noprofile",
      "--norc",
      "-c",
      this.#linux ? script : `${COMPATIBILITY_COMMANDS}\n${script}`,
    ];
  }

  async run(id: string, script: string, options: SandboxRunOptionsV1 = {}) {
    return this.#run(workspaceId(id), script, options);
  }

  async runSystem(
    script: string,
    options: SandboxRunOptionsV1 & { readonly asRoot?: boolean } = {},
  ) {
    if (options.asRoot) {
      return {
        exitCode: 1,
        output: `Install missing developer tools on ${this.#linux ? "this computer" : "the Mac"} with your preferred package manager, then refresh the toolchain list.`,
        timedOut: false,
        truncated: false,
      };
    }
    return this.#run(".system", script, options);
  }

  async runInWorktree(
    path: string,
    script: string,
    options: SandboxRunOptionsV1 & { readonly lockedPython?: boolean },
  ) {
    await directory(path, false);
    const data = await realpath(path);
    const worktreeRoot = dirname(data);
    if (
      basename(worktreeRoot) !== ".teyrin-worktrees" ||
      !/^orch-[a-zA-Z0-9_-]+$/u.test(basename(data))
    ) {
      throw new Error(
        "Native verification requires a Teyrin orchestration worktree.",
      );
    }
    const repository = dirname(worktreeRoot);
    const nodeModules = join(repository, "node_modules");
    const worktreeNodeModules = await lstat(join(data, "node_modules")).catch(
      () => undefined,
    );
    const dependencies = worktreeNodeModules
      ? undefined
      : await realpath(nodeModules).catch(() => undefined);
    let pythonEnvironment: string | undefined;
    if (options.lockedPython) {
      const lockfile = join(data, "uv.lock");
      const info = await lstat(lockfile);
      if (!info.isFile() || info.size > 32 * 1024 * 1024) {
        throw new Error(
          "Python verification needs a regular uv.lock smaller than 32 MB.",
        );
      }
      const key = createHash("sha256")
        .update(data)
        .update("\0")
        .update(await readFile(lockfile))
        .digest("hex");
      await directory(this.#root, true);
      pythonEnvironment = await ensureRelativeDirectory(
        await realpath(this.#root),
        [".runtime", "orchestrate-python", key],
      );
    }
    const staging = await mkdtemp(
      join(await realpath(tmpdir()), "teyrin-verifier-"),
    );
    try {
      const home = await ensureRelativeDirectory(staging, ["home"]);
      const temporary = await ensureRelativeDirectory(staging, ["tmp"]);
      const swiftVerification = /^swift\s+(?:build|test)(?:\s|$)/u.test(script);
      const managedScratch =
        swiftVerification && !/(?:^|\s)--scratch-path(?:[=\s]|$)/u.test(script);
      const verifierScript = managedScratch
        ? `${script} --scratch-path "$TMPDIR/swift-build"`
        : script;
      const locations = {
        data,
        home,
        temporary,
        ...(pythonEnvironment ? { pythonEnvironment } : {}),
      };
      const readOnlyDependencies =
        dependencies === nodeModules ? dependencies : undefined;
      const started = Date.now();
      const result = await this.#runAt(
        locations,
        verifierScript,
        options,
        readOnlyDependencies,
      );
      const remaining = (options.timeoutMs ?? 120_000) - (Date.now() - started);
      if (
        !swiftVerification ||
        result.exitCode === 0 ||
        result.timedOut ||
        remaining <= 0 ||
        /(?:^|\s)--build-system(?:[=\s]|$)/u.test(script) ||
        !/\berror:\s+permissionDenied\b/u.test(result.output) ||
        !/\berror:\s+Ld\s/u.test(result.output)
      ) {
        return result;
      }
      // New Swift versions use Swift Build by default. Its linker can fail
      // inside Seatbelt. SwiftPM's native engine keeps the same sandbox.
      const retryScript = `${script} --build-system native${
        managedScratch ? ' --scratch-path "$TMPDIR/swift-native-build"' : ""
      }`;
      const retry = await this.#runAt(
        locations,
        retryScript,
        { ...options, timeoutMs: remaining },
        readOnlyDependencies,
      );
      return {
        ...retry,
        output: `Swift Build linker permission denied. Retried with SwiftPM's native engine.\n${retry.output}`,
      };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async #run(id: string, script: string, options: SandboxRunOptionsV1) {
    const finish = this.#start(id);
    try {
      return await this.#runAt(
        await this.#locations(id, id === ".system"),
        script,
        options,
      );
    } finally {
      finish();
    }
  }

  async #runAt(
    locations: Locations,
    script: string,
    options: SandboxRunOptionsV1,
    dependencyPath?: string,
  ) {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.#lifetime.signal])
      : this.#lifetime.signal;
    signal.throwIfAborted();
    const launch = await this.#launchOptions(
      locations,
      options.network === true,
      dependencyPath,
    );
    const timeout = Math.min(900_000, options.timeoutMs ?? 120_000);
    signal.throwIfAborted();
    const shell = launch.shell(this.#script(script));
    return spawnBoundedSandboxCommand(shell.command, shell.args, {
      cwd: launch.cwd,
      env: launch.env,
      hardTimeoutMs: timeout,
      input: options.input ?? Buffer.alloc(0),
      maxOutputBytes: options.maxOutputBytes ?? 64 * 1024,
      missingBinaryError: launch.missing,
      ...(options.onOutput ? { onOutput: options.onOutput } : {}),
      processGroup: true,
      signal,
    });
  }

  async importFolder(
    source: string,
    id: string,
    options: {
      readonly exact?: boolean;
      readonly excludeGit?: boolean;
      readonly into?: string;
      readonly onProgress?: (progress: CodeImportProgressV1) => void;
    } = {},
  ): Promise<void> {
    await this.#reserved(workspaceId(id), async () => {
      const locations = await this.#locations(id, true);
      const host = await realpath(source);
      if (inside(host, locations.data) || inside(locations.data, host)) {
        throw new Error(
          "The import source overlaps the destination workspace.",
        );
      }
      const excludes = options.exact ? [] : buildImportExcludes(host);
      const target = await ensureRelativeDirectory(
        locations.data,
        options.into === undefined ? [] : relativeParts(options.into),
      );
      await regularCopies({
        source: host,
        destination: target,
        excludes: options.excludeGit ? [...excludes, ".git"] : excludes,
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      });
    });
  }

  async exportFolder(
    id: string,
    destination: string,
    options: {
      readonly paths?: readonly string[];
    } = {},
  ): Promise<void> {
    await this.#reserved(workspaceId(id), async () => {
      const locations = await this.#locations(id, false);
      const host = await realpath(destination);
      if (inside(host, locations.data) || inside(locations.data, host)) {
        throw new Error(
          "The export destination overlaps the sandbox workspace.",
        );
      }
      await regularCopies({
        source: locations.data,
        destination: host,
        excludes: [...IMPORT_EXCLUDES, ".git"],
        ...(options.paths ? { paths: options.paths } : {}),
      });
    });
  }

  async removeWorkspace(id: string): Promise<void> {
    await this.#reserved(workspaceId(id), async () => {
      await rm(this.workspacePath(id), { recursive: true, force: true });
      await rm(join(this.#root, ".runtime", id), {
        recursive: true,
        force: true,
      });
    });
  }

  async spawnCommand(
    id: string,
    script: string,
    options: {
      readonly network?: boolean;
      readonly pty?: boolean;
    } = {},
  ): Promise<SandboxProcessHandleV1> {
    return this.#spawn(
      workspaceId(id),
      this.#script(script),
      options.network === true,
    );
  }

  async spawnShell(id: string): Promise<SandboxProcessHandleV1> {
    return this.#spawn(workspaceId(id), ["--noprofile", "--norc", "-i"], false);
  }

  async #spawn(
    id: string,
    args: readonly string[],
    network: boolean,
  ): Promise<SandboxProcessHandleV1> {
    const finish = this.#start(id);
    try {
      const launch = await this.#launchOptions(
        await this.#locations(id, false),
        network,
      );
      this.#lifetime.signal.throwIfAborted();
      const shell = launch.shell(args);
      const child = spawn(shell.command, shell.args, {
        cwd: launch.cwd,
        env: launch.env,
        detached: true,
        stdio: "pipe",
      });
      const pid = child.pid;
      if (pid !== undefined) this.#processes.add(pid);
      let result: readonly [number | null, NodeJS.Signals | null] | undefined;
      const watchers = new Set<
        (code: number | null, signal: NodeJS.Signals | null) => void
      >();
      const ended = (code: number | null, signal: NodeJS.Signals | null) => {
        if (result) return;
        result = [code, signal];
        if (pid !== undefined) {
          this.#processes.delete(pid);
          killSandboxProcessGroup(pid);
        }
        finish();
        for (const notify of watchers) notify(...result);
        watchers.clear();
      };
      child.on("exit", () => {
        if (pid !== undefined) killSandboxProcessGroup(pid);
      });
      child.on("close", ended);
      child.on("error", () => ended(127, null));
      child.stdin.on("error", () => undefined);
      return {
        ...(pid !== undefined ? { pid } : {}),
        write: (data) => {
          child.stdin.write(data);
        },
        kill: () => {
          if (pid !== undefined && !result) killSandboxProcessGroup(pid);
        },
        onData(listener) {
          const out = (data: Buffer) =>
            listener(data.toString("utf8"), "stdout");
          const err = (data: Buffer) =>
            listener(data.toString("utf8"), "stderr");
          child.stdout.on("data", out);
          child.stderr.on("data", err);
          return () => {
            child.stdout.off("data", out);
            child.stderr.off("data", err);
          };
        },
        onExit(listener) {
          if (result) listener(...result);
          else watchers.add(listener);
          return () => {
            watchers.delete(listener);
          };
        },
      };
    } catch (error) {
      finish();
      throw error;
    }
  }

  dispose(): void {
    this.#lifetime.abort();
    for (const pid of this.#processes) killSandboxProcessGroup(pid);
  }
}
