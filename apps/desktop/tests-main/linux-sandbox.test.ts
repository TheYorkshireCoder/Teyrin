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
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SeatbeltCodeSandbox } from "../src/main/seatbelt-code-sandbox.js";
import { trackTeyrinLoopbackServer } from "../src/main/teyrin-loopback-ports.js";

/**
 * Tries the ways out of the Linux sandbox for real. Ubuntu lets only named
 * programs use one, so there it runs as Teyrin: `sudo aa-exec -p teyrin …`.
 */
const works = (() => {
  if (process.platform !== "linux") return false;
  try {
    execFileSync(
      "/usr/bin/bwrap",
      ["--unshare-all", "--ro-bind", "/", "/", "/usr/bin/true"],
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
})();

const listen = async (words: string, path?: string): Promise<Server> => {
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.end(words);
  });
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    if (path) server.listen(path, done);
    else server.listen(0, "127.0.0.1", done);
  });
  return server;
};
const portOf = (server: Server) => (server.address() as { port: number }).port;

/** Connects in ways Landlock alone would miss, and says what came back. */
const WAYS_ROUND = `
import ctypes, socket, sys
port = int(sys.argv[1]); name = sys.argv[2]
def attempt(label, run):
    try: print(label, run())
    except Exception as error: print(label, "refused", type(error).__name__)
def read(s):
    s.settimeout(1); return s.recv(100).decode()
def tcp(protocol=0, family=socket.AF_INET, host="127.0.0.1"):
    s = socket.socket(family, socket.SOCK_STREAM, protocol); s.connect((host, port)); return read(s)
def fastopen():
    s = socket.socket(); s.sendto(b"x", 0x20000000, ("127.0.0.1", port)); return read(s)
def later():
    s = socket.socket(); s.setsockopt(6, 30, 1); s.connect(("127.0.0.1", port)); s.send(b"x"); return read(s)
def hidden():
    s = socket.socket(socket.AF_UNIX); s.connect("\\0" + name); return read(s)
def ring():
    r = ctypes.CDLL(None, use_errno=True).syscall(425, 4, ctypes.create_string_buffer(256)); assert r >= 0; return "ring"
attempt("tcp", tcp); attempt("multipath", lambda: tcp(262)); attempt("mapped", lambda: tcp(0, socket.AF_INET6, "::ffff:127.0.0.1"))
attempt("fastopen", fastopen); attempt("later", later); attempt("hidden", hidden); attempt("ring", ring)
`;

test(
  "the Linux sandbox runs tools and keeps everything else out",
  {
    skip: !works,
  },
  async () => {
    // Under the home folder, as the app keeps it, so hiding that is tested too.
    const root = await mkdtemp(join(homedir(), ".teyrin-sandbox-test-"));
    const id = "ws_linux_fixture";
    const sandbox = new SeatbeltCodeSandbox(join(root, "copies"), "linux");
    const hiddenName = `teyrin-fixture-${process.pid}`;
    const [open, own, hidden] = await Promise.all([
      listen("open-service"),
      listen("teyrin-private"),
      listen("desktop-socket", `\0${hiddenName}`),
    ]);
    try {
      const source = join(root, "source");
      await mkdir(source);
      const outside = join(root, "outside.txt");
      await writeFile(outside, "outside");
      await sandbox.importFolder(source, id);
      const workspace = sandbox.workspacePath(id);
      await symlink(outside, join(workspace, "link"));
      const offline = await sandbox.run(
        id,
        [
          "set -ex",
          "printf works > allowed.txt",
          'test "$(cat allowed.txt)" = works',
          "git --version",
          "python3 --version",
          'mkdir -p "$COREPACK_HOME/v1/check" && rmdir "$COREPACK_HOME/v1/check"',
          "if cat link; then exit 31; fi",
          `if cat '${outside}'; then exit 32; fi`,
          `if ls '${join(homedir(), ".config")}'; then exit 33; fi`,
          `test -z "$(ls -A '${homedir()}' | grep -vE '^\\.(teyrin-sandbox-test-.*|cache|nvm)$')"`,
          "if ls /run/user/*; then exit 34; fi",
          "if touch /usr/x /etc/x 2>/dev/null; then exit 35; fi",
          `if python3 -c 'import socket; socket.create_connection(("127.0.0.1", ${portOf(open)}), 1)' 2>/dev/null; then exit 36; fi`,
          'test "$(ls /proc | grep -c "^[0-9]")" -lt 12',
          'test -z "${SSH_AUTH_SOCK-}${DBUS_SESSION_BUS_ADDRESS-}${WAYLAND_DISPLAY-}"',
        ].join("\n"),
      );
      assert.equal(offline.exitCode, 0, offline.output);
      assert.equal(await readFile(outside, "utf8"), "outside");

      // Online, everything but Teyrin's own ports and the desktop's sockets.
      trackTeyrinLoopbackServer(own);
      await writeFile(join(workspace, "ways.py"), WAYS_ROUND);
      const started = Date.now();
      const toOpen = await sandbox.run(
        id,
        `python3 ways.py ${portOf(open)} ${hiddenName}`,
        { network: true },
      );
      const took = Date.now() - started;
      assert.match(toOpen.output, /^tcp open-service$/mu, toOpen.output);
      assert.ok(took < 5_000, `starting online took ${took} ms`);
      const toOwn = await sandbox.run(
        id,
        `python3 ways.py ${portOf(own)} ${hiddenName}`,
        { network: true },
      );
      assert.equal(toOwn.exitCode, 0, toOwn.output);
      assert.equal(toOwn.output.match(/refused/gu)?.length, 7, toOwn.output);
      assert.doesNotMatch(toOwn.output, /teyrin-private|desktop-socket/u);

      // Everything a command started ends with it, even what hid from its group.
      const mark = join(workspace, "still-alive");
      const child = await sandbox.spawnCommand(
        id,
        `setsid bash -c 'while sleep 0.2; do date +%N > still-alive; done' & echo up; wait`,
      );
      await new Promise<void>((done) => {
        child.onData((text) => {
          if (text.includes("up")) done();
        });
      });
      await new Promise((done) => setTimeout(done, 600));
      const ended = new Promise<void>((done) => child.onExit(() => done()));
      child.kill();
      await ended;
      await new Promise((done) => setTimeout(done, 300));
      const last = await readFile(mark, "utf8");
      await new Promise((done) => setTimeout(done, 700));
      assert.equal(await readFile(mark, "utf8"), last);

      const repository = join(root, "repo");
      const worktree = join(repository, ".teyrin-worktrees", "orch-fixture");
      await mkdir(worktree, { recursive: true });
      await mkdir(join(repository, "node_modules"));
      const dependency = join(repository, "node_modules", "fixture.txt");
      await writeFile(dependency, "dependency");
      const checked = await sandbox.runInWorktree(
        worktree,
        [
          "set -e",
          "printf verifier > checked.txt",
          `test "$(cat '${dependency}')" = dependency`,
          `if printf changed > '${dependency}'; then exit 41; fi`,
          `if ls '${repository}/.git' '${outside}'; then exit 42; fi`,
        ].join("\n"),
        {},
      );
      assert.equal(checked.exitCode, 0, checked.output);
      assert.equal(await readFile(dependency, "utf8"), "dependency");
      await access(join(worktree, "checked.txt"));
    } finally {
      sandbox.dispose();
      for (const server of [open, own, hidden]) server.close();
      await rm(root, { force: true, recursive: true });
    }
  },
);

test(
  "on Linux without bubblewrap a command says what to install",
  {
    skip: process.platform === "linux" || process.platform === "win32",
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "teyrin-no-bwrap-"));
    const sandbox = new SeatbeltCodeSandbox(root, "linux");
    try {
      await assert.rejects(
        sandbox.runSystem("true").then(({ exitCode, output }) => {
          if (exitCode !== 0) throw new Error(output);
        }),
        /apt install bubblewrap/u,
      );
    } finally {
      sandbox.dispose();
      await rm(root, { force: true, recursive: true });
    }
  },
);
