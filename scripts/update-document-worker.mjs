// Installs the repository's document worker into the Teyrin WSL sandbox.
//
// The sandbox has drive mounts and Windows interop turned off, so the file is
// piped in on stdin rather than copied from /mnt. It is installed root-owned
// and read-only to the `teyrin` user, line endings are normalised, and the
// SBOM hash is refreshed. Run: node scripts/update-document-worker.mjs
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DISTRIBUTION = "Ubuntu-24.04";
const TARGET = "/opt/teyrin/bin/document-worker";
const source = readFileSync(
  new URL("../infra/sandbox/document-worker.py", import.meta.url),
);
const normalised = Buffer.from(source.toString("utf8").replace(/\r\n/gu, "\n"));
const expected = createHash("sha256").update(normalised).digest("hex");
const wsl = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "wsl.exe",
);

const install = [
  "set -eu",
  `tmp="$(mktemp ${TARGET}.XXXXXX)"`,
  'cat > "$tmp"',
  `install -o root -g root -m 0755 "$tmp" ${TARGET}`,
  'rm -f "$tmp"',
  `actual="$(sha256sum ${TARGET} | awk '{print $1}')"`,
  `[ "$actual" = "${expected}" ] || { echo "hash mismatch: $actual" >&2; exit 1; }`,
  `sed -i "s/^document-worker-sha256 .*/document-worker-sha256 $actual/" /opt/teyrin/sbom/base-packages.txt`,
  `echo "$actual"`,
].join("\n");

const result = spawnSync(
  wsl,
  [
    "--distribution",
    DISTRIBUTION,
    "--user",
    "root",
    "--exec",
    "/bin/sh",
    "-c",
    install,
  ],
  { input: normalised, windowsHide: true },
);
if (result.status !== 0) {
  process.stderr.write(result.stderr.toString("utf8"));
  process.exit(result.status ?? 1);
}
process.stdout.write(
  `Installed document worker ${result.stdout.toString("utf8").trim()}\n`,
);
