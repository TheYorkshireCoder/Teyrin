/* global process */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";

import {
  SeatbeltCodeSandbox,
  seatbeltProfile,
} from "../src/main/seatbelt-code-sandbox.js";
import { trackTeyrinLoopbackServer } from "../src/main/teyrin-loopback-ports.js";

const fixtureId = "ws_seatbelt";
const shellQuote = (value: string): string =>
  "'" + value.replace(/'/gu, "'\\''") + "'";

test("Seatbelt isolates each workspace and leaves network disabled by default", () => {
  const profile = seatbeltProfile(
    { data: "/ws", home: "/home", temporary: "/tmp" },
    ["/tools"],
    false,
  );
  assert.match(profile, /\(deny default\)/u);
  assert.match(
    profile,
    /file-read\* file-write\* file-map-executable \(subpath "\/ws"\)/u,
  );
  // System toolchain ancestor dirs (/opt, /Library) allow strictly metadata
  // lstat for Homebrew/Node realpath resolution without widening directory reads.
  assert.match(profile, /\(allow file-read-metadata \(literal "\/opt"\)\)/u);
  assert.match(
    profile,
    /\(allow file-read-metadata \(literal "\/Library"\)\)/u,
  );
  assert.match(
    profile,
    /\(allow file-read\* [^\n]*\(literal "\/private\/var\/select\/sh"\)\)/u,
  );
  assert.doesNotMatch(profile, /\(subpath "\/opt"\)/u);
  assert.doesNotMatch(profile, /\(subpath "\/Library"\)/u);
  assert.doesNotMatch(profile, /network-|appleevent-send|LaunchServices/u);
  assert.match(
    seatbeltProfile(
      { data: "/ws", home: "/home", temporary: "/tmp" },
      [],
      true,
    ),
    /network-outbound.*remote tcp/u,
  );
  assert.match(
    seatbeltProfile(
      { data: "/ws", home: "/home", temporary: "/tmp" },
      [],
      true,
    ),
    /network-outbound \(remote unix-socket \(path-literal "\/private\/var\/run\/mDNSResponder"\)\)/u,
  );
  const guarded = seatbeltProfile(
    { data: "/ws", home: "/home", temporary: "/tmp" },
    [],
    true,
    [4711, 0, 70_000],
  );
  assert.match(
    guarded,
    /\(deny network-outbound \(remote ip "localhost:4711"\)\)/u,
  );
  assert.doesNotMatch(guarded, /0\.0\.0\.0:/u);
  assert.doesNotMatch(guarded, /localhost:0\)|localhost:70000/u);
  assert.ok(
    guarded.indexOf("localhost:4711") >
      guarded.indexOf("(allow network-outbound (remote tcp)"),
    "the deny must follow the broad allow so it wins",
  );
});

test("native workspace copies exclude build state and never follow links on export", async () => {
  const root = await mkdtemp(join(tmpdir(), "teyrin-seatbelt-copy-"));
  const sandbox = new SeatbeltCodeSandbox(join(root, "copies"));
  try {
    const source = join(root, "source");
    const destination = join(root, "output");
    await mkdir(join(source, "node_modules"), { recursive: true });
    await mkdir(destination);
    await writeFile(join(source, "kept.txt"), "owned");
    await writeFile(join(source, "node_modules", "ignored"), "ignored");
    await mkdir(join(root, "outside"), { recursive: true });
    await symlink(
      join(root, "outside"),
      join(source, "import-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await sandbox.importFolder(source, fixtureId);
    assert.equal(
      await readFile(
        join(sandbox.workspacePath(fixtureId), "kept.txt"),
        "utf8",
      ),
      "owned",
    );
    await assert.rejects(
      access(join(sandbox.workspacePath(fixtureId), "node_modules")),
    );
    await assert.rejects(
      access(join(sandbox.workspacePath(fixtureId), "import-link")),
    );
    await symlink(
      source,
      join(sandbox.workspacePath(fixtureId), "export-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await assert.rejects(
      sandbox.exportFolder(fixtureId, destination, {
        paths: ["export-link/kept.txt"],
      }),
      /real directory/u,
    );
    await sandbox.exportFolder(fixtureId, destination);
    assert.equal(
      await readFile(join(destination, "kept.txt"), "utf8"),
      "owned",
    );
    await sandbox.removeWorkspace(fixtureId);
    await assert.rejects(access(sandbox.workspacePath(fixtureId)));
  } finally {
    sandbox.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "locked Python setup gives an offline worktree a read-only environment without exposing the parent",
  {
    skip: process.platform !== "darwin",
  },
  async (t) => {
    try {
      execFileSync(
        "/usr/bin/sandbox-exec",
        ["-p", "(version 1)(allow default)", "/usr/bin/true"],
        { stdio: "ignore" },
      );
      execFileSync("uv", ["--version"], { stdio: "ignore" });
    } catch {
      t.skip("This test needs local uv and nested Seatbelt access.");
      return;
    }
    const root = await mkdtemp(join(tmpdir(), "teyrin-seatbelt-python-"));
    const repo = join(root, "repository");
    const worktree = join(repo, ".teyrin-worktrees", "orch-locked-python");
    const sandbox = new SeatbeltCodeSandbox(join(root, "runtime"));
    const manifest =
      '[project]\nname = "teyrin-python-fixture"\nversion = "0.0.1"\nrequires-python = ">=3.9"\n';
    try {
      await mkdir(worktree, { recursive: true });
      await writeFile(join(repo, "pyproject.toml"), manifest);
      await writeFile(join(worktree, "pyproject.toml"), manifest);
      await writeFile(
        join(worktree, "test_fixture.py"),
        "import unittest\nclass Sample(unittest.TestCase):\n def test_fixture(self): self.assertEqual(1 + 1, 2)\n",
      );
      execFileSync(
        "uv",
        ["lock", "--offline", "--no-config", "--no-python-downloads"],
        { cwd: worktree, stdio: "ignore" },
      );
      const setup = await sandbox.runInWorktree(
        worktree,
        "uv sync --offline --locked --no-build --no-install-project --no-config",
        { network: true, lockedPython: true, timeoutMs: 10_000 },
      );
      assert.equal(setup.exitCode, 0, setup.output);
      const checked = await sandbox.runInWorktree(
        worktree,
        "uv run --offline --no-sync python -m unittest",
        { lockedPython: true, timeoutMs: 10_000 },
      );
      assert.equal(checked.exitCode, 0, checked.output);
      assert.match(checked.output, /Ran 1 test/u);
      await assert.rejects(access(join(worktree, ".venv")));
      await assert.rejects(access(join(worktree, "__pycache__")));
      const accessCheck = await sandbox.runInWorktree(
        worktree,
        'test ! -r ../../pyproject.toml && ! touch "$UV_PROJECT_ENVIRONMENT/pollute"',
        { lockedPython: true, timeoutMs: 10_000 },
      );
      assert.equal(accessCheck.exitCode, 0, accessCheck.output);
    } finally {
      sandbox.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "real Seatbelt runs tools, blocks outside paths and network, and kills background commands on Stop",
  {
    skip: process.platform !== "darwin",
  },
  async (t) => {
    try {
      execFileSync(
        "/usr/bin/sandbox-exec",
        ["-p", "(version 1)(allow default)", "/usr/bin/true"],
        { stdio: "ignore" },
      );
    } catch {
      t.skip("The test runner disallows nested Seatbelt profiles.");
      return;
    }
    const root = await mkdtemp(join(tmpdir(), "teyrin-seatbelt-integration-"));
    const sandbox = new SeatbeltCodeSandbox(join(root, "copies"));
    const listener = createServer((socket) => socket.end("seatbelt-fixture\n"));
    try {
      await new Promise<void>((done, reject) => {
        listener.once("error", reject);
        listener.listen(0, "127.0.0.1", done);
      });
      const address = listener.address();
      assert.ok(address && typeof address === "object");
      const source = join(root, "source");
      await mkdir(source);
      const outside = join(root, "outside.txt");
      await writeFile(outside, "outside");
      await sandbox.importFolder(source, fixtureId);
      await symlink(
        outside,
        join(sandbox.workspacePath(fixtureId), "fixture-link"),
      );
      const result = await sandbox.run(
        fixtureId,
        [
          "set -ex",
          "printf 'works' > allowed.txt",
          'test "$(cat allowed.txt)" = works',
          'test "$(printf test | base64 -w0)" = dGVzdA==',
          'test -d "$(realpath -e -- .)"',
          'test "$(dd if=allowed.txt count=1 status=none)" = works',
          'mkdir -p "$COREPACK_HOME/v1/write-check" && rmdir "$COREPACK_HOME/v1/write-check"',
          "git --version",
          "if command -v node >/dev/null; then node --version; fi",
          "if command -v npm >/dev/null; then npm --version; fi",
          "if [ -d /opt ] && ls /opt >/dev/null 2>&1; then exit 37; fi",
          'if [ -n "${DEVELOPER_DIR-}" ]; then /usr/bin/python3 --version && /usr/bin/clang --version; fi',
          "/usr/bin/perl -MPOSIX -e 'my $sid = POSIX::setsid(); exit((!defined($sid) || $sid == -1) ? 0 : 1);'",
          "if cat fixture-link; then exit 31; fi",
          `if cat ${shellQuote(outside)}; then exit 32; fi`,
          `if printf changed > ${shellQuote(outside)}; then exit 33; fi`,
          `if /usr/bin/nc -z -w 1 127.0.0.1 ${address.port}; then exit 34; fi`,
          'test -z "${SSH_AUTH_SOCK-}"',
        ].join("\n"),
      );
      assert.equal(result.exitCode, 0, result.output);
      assert.doesNotMatch(result.output, /\/private\/var\/select\/sh/u);
      assert.equal(await readFile(outside, "utf8"), "outside");
      const network = await sandbox.run(
        fixtureId,
        `/usr/bin/nc -w 2 127.0.0.1 ${address.port}`,
        { network: true },
      );
      assert.equal(network.exitCode, 0, network.output);
      assert.match(network.output, /seatbelt-fixture/u);
      // Network approval never opens Teyrin's own loopback services, while still
      // allowing other networked endpoints under Seatbelt.
      const teyrinService = createServer((socket) =>
        socket.end("teyrin-private\n"),
      );
      trackTeyrinLoopbackServer(teyrinService);
      await new Promise<void>((done, reject) => {
        teyrinService.once("error", reject);
        teyrinService.listen(0, "127.0.0.1", done);
      });
      try {
        const servicePort = (teyrinService.address() as { port: number }).port;
        const allowedWithGuard = await sandbox.run(
          fixtureId,
          `/usr/bin/nc -w 2 127.0.0.1 ${address.port}`,
          { network: true },
        );
        assert.equal(allowedWithGuard.exitCode, 0, allowedWithGuard.output);
        assert.doesNotMatch(allowedWithGuard.output, /sandbox-exec:/u);
        assert.match(allowedWithGuard.output, /seatbelt-fixture/u);

        const blocked = await sandbox.run(
          fixtureId,
          `/usr/bin/nc -w 2 127.0.0.1 ${servicePort} || true`,
          { network: true },
        );
        assert.doesNotMatch(blocked.output, /sandbox-exec:/u);
        assert.doesNotMatch(blocked.output, /teyrin-private/u);
      } finally {
        await new Promise<void>((done) => teyrinService.close(() => done()));
      }
      const repository = join(root, "repo");
      const worktree = join(repository, ".teyrin-worktrees", "orch-fixture");
      const dependencies = join(repository, "node_modules");
      await mkdir(worktree, { recursive: true });
      await mkdir(dependencies);
      const dependency = join(dependencies, "fixture.txt");
      await writeFile(dependency, "dependency");
      const verified = await sandbox.runInWorktree(
        worktree,
        [
          "set -e",
          'test "$COREPACK_ENABLE_NETWORK" = 0',
          "printf verifier > checked.txt",
          `test "$(cat ${shellQuote(dependency)})" = dependency`,
          `if printf changed > ${shellQuote(dependency)}; then exit 35; fi`,
          `if cat ${shellQuote(outside)}; then exit 36; fi`,
        ].join("\n"),
        {},
      );
      assert.equal(verified.exitCode, 0, verified.output);
      assert.equal(
        await readFile(join(worktree, "checked.txt"), "utf8"),
        "verifier",
      );
      assert.equal(await readFile(dependency, "utf8"), "dependency");
      const cacheEntry = join(
        homedir(),
        ".cache/node/corepack/v1/pnpm/11.16.0",
      );
      if (
        await access(cacheEntry).then(
          () => true,
          () => false,
        )
      ) {
        await writeFile(
          join(worktree, "package.json"),
          JSON.stringify({
            name: "teyrin-seatbelt-corepack-fixture",
            packageManager: "pnpm@11.16.0",
            scripts: {
              verify: "node -e \"console.log('cached pnpm ran offline')\"",
            },
          }),
        );
        const packageManager = await sandbox.runInWorktree(
          worktree,
          "corepack pnpm run verify",
          {},
        );
        assert.equal(packageManager.exitCode, 0, packageManager.output);
        assert.match(packageManager.output, /cached pnpm ran offline/u);
      }
      await assert.rejects(
        sandbox.runInWorktree(repository, "true", {}),
        /orchestration worktree/u,
      );
      // When worktree already has its own node_modules, Seatbelt must NOT pass
      // repository/node_modules as readOnlyDependencies, so escaping links fail closed.
      const provisionedWorktree = join(
        repository,
        ".teyrin-worktrees",
        "orch-provisioned",
      );
      await mkdir(join(provisionedWorktree, "node_modules"), {
        recursive: true,
      });
      await symlink(
        dependency,
        join(provisionedWorktree, "node_modules", "escape-link"),
      );
      const escapeAttempt = await sandbox.runInWorktree(
        provisionedWorktree,
        [
          `if cat ${shellQuote(dependency)}; then exit 41; fi`,
          "if cat node_modules/escape-link; then exit 42; fi",
        ].join("\n"),
        {},
      );
      assert.equal(escapeAttempt.exitCode, 0, escapeAttempt.output);
      const controller = new AbortController();
      const running = sandbox.run(
        fixtureId,
        "(sleep 1; printf late > late.txt) & wait",
        { signal: controller.signal },
      );
      setTimeout(() => controller.abort(), 150);
      assert.notEqual((await running).exitCode, 0);
      await new Promise((resolve) => setTimeout(resolve, 1_050));
      await assert.rejects(
        access(join(sandbox.workspacePath(fixtureId), "late.txt")),
      );
    } finally {
      listener.close();
      sandbox.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);
