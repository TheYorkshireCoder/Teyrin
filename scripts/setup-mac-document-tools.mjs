// Installs Teyrin's document tools in the macOS Lima sandbox (teyrin-sandbox).
//
// Word, Excel and PowerPoint jobs run /opt/teyrin/bin/document-worker inside
// the VM with no network, and it needs LibreOffice and poppler-utils there to
// render previews and convert to PDF. This is the Mac counterpart of
// infra/sandbox/provision-ubuntu.sh (WSL).
//
// The worker is piped in on stdin (the VM has no host mounts), installed
// root-owned and read-only to the `teyrin` user, and its hash is checked.
//
//   node scripts/setup-mac-document-tools.mjs               worker + packages
//   node scripts/setup-mac-document-tools.mjs --worker-only update the worker
//
// Installing the packages downloads them from Ubuntu's archive into the VM.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const INSTANCE = process.env.TEYRIN_LIMA_INSTANCE ?? "teyrin-sandbox";
const TARGET = "/opt/teyrin/bin/document-worker";
const workerOnly = process.argv.includes("--worker-only");

if (process.platform !== "darwin") {
  process.stderr.write(
    "This script is for macOS. On Windows use scripts/update-document-worker.mjs.\n",
  );
  process.exit(1);
}

const limactl =
  ["/opt/homebrew/bin/limactl", "/usr/local/bin/limactl"].find((path) =>
    existsSync(path),
  ) ?? "limactl";

const source = readFileSync(
  new URL("../infra/sandbox/document-worker.py", import.meta.url),
);
const normalised = Buffer.from(source.toString("utf8").replace(/\r\n/gu, "\n"));
const expected = createHash("sha256").update(normalised).digest("hex");

const packages = workerOnly
  ? []
  : [
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update",
      "apt-get install --yes --no-install-recommends libreoffice-writer libreoffice-calc libreoffice-impress poppler-utils python3",
    ];

const install = [
  "set -eu",
  ...packages,
  "id teyrin >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin teyrin",
  "install -d -o root -g root -m 0755 /opt/teyrin/bin /opt/teyrin/sbom",
  "install -d -o teyrin -g teyrin -m 0700 /var/lib/teyrin/jobs",
  `tmp="$(mktemp ${TARGET}.XXXXXX)"`,
  'cat > "$tmp"',
  `install -o root -g root -m 0755 "$tmp" ${TARGET}`,
  'rm -f "$tmp"',
  `actual="$(sha256sum ${TARGET} | awk '{print $1}')"`,
  `[ "$actual" = "${expected}" ] || { echo "hash mismatch: $actual" >&2; exit 1; }`,
  "{",
  '  echo "document-worker-sha256 $actual"',
  "  dpkg-query -W -f='${Package} ${Version}\\n' libreoffice-calc libreoffice-impress libreoffice-writer poppler-utils python3 2>/dev/null || true",
  "} >/opt/teyrin/sbom/base-packages.txt",
  "chmod 0644 /opt/teyrin/sbom/base-packages.txt",
  'missing=""',
  "for tool in /usr/bin/libreoffice /usr/bin/pdftoppm /usr/bin/pdfdetach /usr/bin/python3; do",
  '  [ -x "$tool" ] || missing="$missing $tool"',
  "done",
  'echo "worker $actual"',
  'if [ -n "$missing" ]; then echo "missing:$missing"; fi',
].join("\n");

const result = spawnSync(
  limactl,
  [
    "shell",
    "--workdir",
    "/",
    INSTANCE,
    "--",
    "sudo",
    "-n",
    "/bin/sh",
    "-c",
    install,
  ],
  {
    env: {
      HOME: process.env.HOME,
      PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    },
    input: normalised,
    stdio: ["pipe", "pipe", "inherit"],
  },
);
if (result.error) {
  process.stderr.write(
    `Could not run limactl (${result.error.message}). Install Lima and let Teyrin create the ${INSTANCE} VM first.\n`,
  );
  process.exit(1);
}
const output = result.stdout.toString("utf8").trim();
if (result.status !== 0) {
  process.stderr.write(`${output}\nSetup failed (exit ${result.status}).\n`);
  process.exit(result.status ?? 1);
}
const missing = /^missing:(.*)$/mu.exec(output)?.[1]?.trim();
process.stdout.write(`Installed the document worker (${expected}).\n`);
if (missing) {
  process.stdout.write(
    `Still missing in the VM: ${missing}. Run without --worker-only to install LibreOffice and poppler-utils.\n`,
  );
} else {
  process.stdout.write("LibreOffice and poppler-utils are ready.\n");
}
