/* Live macOS Seatbelt containment check for the native CLI profile.
 * Uses a disposable fake home under /Users/Shared, never the owner's data.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { nativeCliSeatbeltProfile } from "../../../packages/model-fabric/dist/native-cli-session.js";

const home = mkdtempSync("/Users/Shared/teyrin-containment-");
const work = join(home, "work");
mkdirSync(join(home, ".claude"), { recursive: true });
mkdirSync(join(home, ".codex"), { recursive: true });
mkdirSync(join(home, ".config", "opencode"), { recursive: true });
mkdirSync(join(home, "Library", "Caches", "opencode"), { recursive: true });
mkdirSync(join(home, "Library", "Caches", "other"), { recursive: true });
mkdirSync(join(home, ".npm"), { recursive: true });
mkdirSync(work, { recursive: true });
writeFileSync(join(home, ".claude", "secret"), "claude-secret\n");
writeFileSync(join(home, ".codex", "secret"), "codex-secret\n");
writeFileSync(join(home, ".config", "opencode", "config.json"), "{}\n");
writeFileSync(join(work, "file.txt"), "workspace\n");

const profile = nativeCliSeatbeltProfile({
  binaryPath: "/bin/sh",
  env: { HOME: home },
  providerId: "opencode-cli",
  workspaceRoot: work,
});

function run(command) {
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      ["-p", profile, "--", "/bin/sh", "-c", command],
      {
        cwd: work,
        encoding: "utf8",
        env: { HOME: home, PATH: "/usr/bin:/bin" },
      },
    );
    return true;
  } catch {
    return false;
  }
}

const cases = [
  [
    "reads selected engine config",
    `cat ${join(home, ".config", "opencode", "config.json")}`,
    true,
  ],
  ["reads workspace file", `cat ${join(work, "file.txt")}`, true],
  ["writes workspace file", `touch ${join(work, "new.txt")}`, true],
  [
    "writes selected engine cache",
    `touch ${join(home, "Library", "Caches", "opencode", "new")}`,
    true,
  ],
  [
    "denies other engine config",
    `cat ${join(home, ".claude", "secret")}`,
    false,
  ],
  [
    "denies another other engine config",
    `cat ${join(home, ".codex", "secret")}`,
    false,
  ],
  ["denies toolchain writes", `touch ${join(home, ".npm", "new")}`, false],
  [
    "denies unrelated cache writes",
    `touch ${join(home, "Library", "Caches", "other", "new")}`,
    false,
  ],
  [
    "denies outside-home reads",
    `cat ${join(process.cwd(), "package.json")}`,
    false,
  ],
];

let failed = 0;
try {
  for (const [name, command, expected] of cases) {
    const actual = run(command);
    const ok = actual === expected;
    if (!ok) failed += 1;
    console.log(
      `${ok ? "PASS" : "FAIL"} ${name}: expected ${expected}, got ${actual}`,
    );
  }
} finally {
  rmSync(home, { force: true, recursive: true });
}
if (failed > 0) process.exitCode = 1;
