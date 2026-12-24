#!/bin/sh
# Must be invoked as root only during local alpha provisioning.
set -eu

[ "$(id -u)" -eq 0 ] || {
  echo "provisioning requires root" >&2
  exit 1
}

agent_source="${1:?pass the guest-agent source path as the first argument}"
document_worker_source="${2:?pass the document-worker source path as the second argument}"
[ -f "$agent_source" ] || {
  echo "guest-agent source does not exist" >&2
  exit 1
}
[ -f "$document_worker_source" ] || {
  echo "document-worker source does not exist" >&2
  exit 1
}

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install --yes --no-install-recommends \
  libreoffice-writer=4:24.2.7-0ubuntu0.24.04.6 \
  libreoffice-calc=4:24.2.7-0ubuntu0.24.04.6 \
  libreoffice-impress=4:24.2.7-0ubuntu0.24.04.6 \
  poppler-utils=24.02.0-1ubuntu9.9 \
  python3=3.12.3-0ubuntu2.1

id teyrin >/dev/null 2>&1 || useradd --create-home --shell /bin/sh teyrin
install -d -o root -g root -m 0755 /opt/teyrin/bin /opt/teyrin/sbom
install -d -o teyrin -g teyrin -m 0700 /var/lib/teyrin/jobs
install -o root -g root -m 0755 "$agent_source" /opt/teyrin/bin/guest-agent
install -o root -g root -m 0755 "$document_worker_source" /opt/teyrin/bin/document-worker
sed -i 's/\r$//' /opt/teyrin/bin/guest-agent
sed -i 's/\r$//' /opt/teyrin/bin/document-worker
printf '%s\n' 'TeyrinSandbox Ubuntu 24.04 alpha guest' >/etc/teyrin-sandbox-release

cat >/etc/wsl.conf <<'EOF'
[automount]
enabled=false
mountFsTab=false

[interop]
enabled=false
appendWindowsPath=false
EOF

{
  echo "guest-agent-sha256 $(sha256sum /opt/teyrin/bin/guest-agent | awk '{print $1}')"
  echo "document-worker-sha256 $(sha256sum /opt/teyrin/bin/document-worker | awk '{print $1}')"
  dpkg-query -W -f='${Package} ${Version}\n' base-files bash coreutils libreoffice-calc libreoffice-impress libreoffice-writer mawk poppler-utils python3 sed util-linux
} >/opt/teyrin/sbom/base-packages.txt
chmod 0644 /opt/teyrin/sbom/base-packages.txt
