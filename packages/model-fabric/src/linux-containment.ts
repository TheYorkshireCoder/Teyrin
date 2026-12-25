import { existsSync, lstatSync, readlinkSync } from "node:fs";

/**
 * Contains a program on Linux with bubblewrap, the sandbox Flatpak uses.
 *
 * The program sees only the folders it is given and its own processes, and
 * everything it started ends with it. Off the network it has none at all.
 * On it, Teyrin's own local ports, the desktop's hidden sockets and the ways
 * round those two rules are closed by the kernel; where the kernel is too old
 * to do that the program is not started.
 */
export const LINUX_SANDBOX_COMMAND = "/usr/bin/bwrap";
export const LINUX_SANDBOX_MISSING =
  "Teyrin's Linux sandbox needs bubblewrap. Install it with “sudo apt install bubblewrap” (Ubuntu, Debian) or “sudo dnf install bubblewrap” (Fedora), then try again.";

/**
 * Runs inside the sandbox just before the program. Two layers:
 * - Landlock allows TCP connections to every port but the blocked ones.
 * - seccomp refuses what Landlock cannot see (Multipath TCP, TCP fast open,
 *   io_uring) and, before Linux 6.12 where Landlock covers them, connections
 *   to the desktop's sockets.
 */
const NETWORK_GUARD = `
import ctypes, os, platform, struct, sys
libc = ctypes.CDLL(None, use_errno=True)
def call(number, *args):
    result = libc.syscall(ctypes.c_long(number), *[
        ctypes.c_long(a) if isinstance(a, int) else a for a in args])
    if result < 0:
        raise OSError(ctypes.get_errno(), "refused by the kernel")
    return result
def prctl(option, first, second=0):
    return libc.prctl(option, *[ctypes.c_ulong(a) for a in (first, second, 0, 0)])
try:
    split = sys.argv.index("--")
    blocked = set(int(port) for port in sys.argv[1:split])
    command = sys.argv[split + 1:]
    numbers = {
        "x86_64": (0xC000003E, 41, 44, 46, 307, 54),
        "aarch64": (0xC00000B7, 198, 206, 211, 269, 208),
    }[platform.machine()]
    abi = call(444, None, 0, 1)
    if abi < 4:
        raise OSError("Linux 6.7 or later is needed")
    if prctl(38, 1) != 0:
        raise OSError("no_new_privs")
    connect = 2
    ruleset = struct.pack("QQQ", 0, connect, 1) if abi >= 6 else struct.pack("QQ", 0, connect)
    fd = call(444, ctypes.c_char_p(ruleset), len(ruleset), 0)
    rule = ctypes.create_string_buffer(16)
    for port in range(65536):
        if port not in blocked:
            struct.pack_into("QQ", rule, 0, connect, port)
            call(445, fd, 2, rule, 0)
    call(446, fd, 0)
    os.close(fd)
    arch, socket, sendto, sendmsg, sendmmsg, setsockopt = numbers
    ALLOW, DENY, NOSYS, KILL = 0x7FFF0000, 0x00050001, 0x00050026, 0x80000000
    code = []
    def load(offset): code.append((0x20, 0, 0, offset))
    def when(value, *then):
        # If the loaded word equals value, run the steps, else skip them.
        code.append((0x15, 0, len(then), value)); code.extend(then)
    def ret(value): return (0x06, 0, 0, value)
    def arg(index): return 16 + 8 * index
    load(4)
    code.append((0x15, 1, 0, arch)); code.append(ret(KILL))
    load(0)
    code.append((0x35, 0, 1, 0x40000000)); code.append(ret(DENY))
    when(425, ret(NOSYS))
    family = [(0x15, 0, 1, 1), ret(DENY)] if abi < 6 else []
    when(socket, (0x20, 0, 0, arg(0)), *family, (0x20, 0, 0, arg(2)),
         (0x15, 0, 1, 262), ret(DENY), ret(ALLOW))
    fast = lambda index: ((0x20, 0, 0, arg(index)), (0x45, 0, 1, 0x20000000), ret(DENY), ret(ALLOW))
    when(sendto, *fast(3)); when(sendmsg, *fast(2)); when(sendmmsg, *fast(3))
    when(setsockopt, (0x20, 0, 0, arg(1)), (0x15, 0, 3, 6), (0x20, 0, 0, arg(2)),
         (0x15, 0, 1, 30), ret(DENY), ret(ALLOW))
    code.append(ret(ALLOW))
    body = ctypes.create_string_buffer(b"".join(struct.pack("HBBI", *step) for step in code))
    program = ctypes.create_string_buffer(struct.pack("HxxxxxxQ", len(code), ctypes.addressof(body)))
    if prctl(22, 2, ctypes.addressof(program)) != 0:
        raise OSError(ctypes.get_errno(), "seccomp")
except Exception as error:
    sys.stderr.write("Teyrin could not keep this command away from its own local services, so it was not started (%s).\\n" % error)
    sys.exit(126)
try:
    os.execvp(command[0], command)
except OSError as error:
    sys.stderr.write("%s: %s\\n" % (command[0], error.strerror))
    sys.exit(127)
`;

export interface LinuxContainmentV1 {
  readonly args: readonly string[];
  readonly blockedLoopbackPorts: readonly number[];
  readonly command: string;
  readonly cwd: string;
  /** Hidden behind an empty folder. Applied after the read-only system. */
  readonly hidden?: readonly string[];
  readonly network: boolean;
  /** Missing ones are skipped. Later folders lie on top of earlier ones. */
  readonly readOnly: readonly string[];
  readonly writable: readonly string[];
}

/** The folders any program needs; nothing of the owner's is among them. */
export function linuxSystemFolders(
  probe: (path: string) => string | undefined = linkTarget,
): readonly string[] {
  return [
    ...["--ro-bind", "/usr", "/usr"],
    ...["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"].flatMap(
      (path) => {
        const target = probe(path);
        return target
          ? ["--symlink", target, path]
          : ["--ro-bind-try", path, path];
      },
    ),
    ...["--ro-bind", "/etc", "/etc"],
  ];
}

function linkTarget(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
}

export function linuxContainmentInvocation(
  input: LinuxContainmentV1,
  systemFolders: readonly string[] = linuxSystemFolders(),
): { readonly args: readonly string[]; readonly command: string } {
  const ports = input.blockedLoopbackPorts.filter(
    (port) => Number.isInteger(port) && port > 0 && port < 65_536,
  );
  return {
    args: [
      "--unshare-user",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-cgroup-try",
      ...(input.network ? [] : ["--unshare-net"]),
      "--die-with-parent",
      "--new-session",
      ...systemFolders,
      ...["--proc", "/proc", "--dev", "/dev"],
      ...["--tmpfs", "/tmp", "--tmpfs", "/run"],
      // Where the usual resolver writes its settings; not its sockets.
      ...(input.network
        ? [
            "/run/systemd/resolve/stub-resolv.conf",
            "/run/systemd/resolve/resolv.conf",
            "/run/NetworkManager/resolv.conf",
          ].flatMap((path) => ["--ro-bind-try", path, path])
        : []),
      ...(input.hidden ?? []).flatMap((path) => ["--tmpfs", path]),
      ...input.readOnly.flatMap((path) => ["--ro-bind-try", path, path]),
      ...input.writable.flatMap((path) => ["--bind-try", path, path]),
      ...["--chdir", input.cwd, "--"],
      ...(input.network
        ? [
            "/usr/bin/python3",
            "-I",
            "-c",
            NETWORK_GUARD,
            ...ports.map(String),
            "--",
          ]
        : []),
      input.command,
      ...input.args,
    ],
    command: LINUX_SANDBOX_COMMAND,
  };
}

export function linuxSandboxInstalled(): boolean {
  return existsSync(LINUX_SANDBOX_COMMAND);
}
