#!/bin/sh
# Teyrin official installer — https://teyrin.app/download
# Inspect this script freely before running. Every download is verified
# against the exact SHA-256 checksum published at https://teyrin.app/download.
#
# Usage:
#   curl -fsSL https://teyrin.app/install.sh | sh
#   curl -fsSL https://teyrin.app/install.sh | sh -s -- --dry-run

set -eu

TEYRIN_VERSION="0.10.35"
BASE_URL="https://download.teyrin.app"

SHA_MAC_ARM64="a8830b4937698fc02978088ef1087f115881594ebd0938452367685a3d0e6ce5"
SHA_LINUX_AMD64_DEB="40d2eb416e8a69a41f606258472b14bcea6c100dbdcfcd5807da911bf0085b96"
SHA_LINUX_ARM64_DEB="9b67766b15523239ef95c41ac39de71bb091188f98cc809d019389285fd8c1ac"
SHA_LINUX_X64_RPM="f757905ca160fb69ce1925e70a958cf3f723414896a832e45310e64ad34bf7cd"
SHA_LINUX_ARM64_RPM="62ea7d417f977c39b509f52c660fb297825e0e9fd62b36627ff85b0de7719c96"

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
    --help|-h)
      printf '%s\n' \
        "Teyrin installer (v${TEYRIN_VERSION})" \
        "" \
        "Usage:" \
        "  curl -fsSL https://teyrin.app/install.sh | sh" \
        "  curl -fsSL https://teyrin.app/install.sh | sh -s -- --dry-run" \
        "" \
        "macOS (Homebrew): brew install --cask theyorkshirecoder/teyrin/teyrin" \
        "Manual downloads: https://teyrin.app/download"
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$arg" >&2
      exit 1
      ;;
  esac
done

TMP_DIR=""
MOUNT_DIR=""

cleanup() {
  if [ -n "$MOUNT_DIR" ] && [ -d "$MOUNT_DIR" ]; then
    hdiutil detach "$MOUNT_DIR" -quiet >/dev/null 2>&1 || true
  fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT INT TERM

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf 'Error: required command "%s" was not found.\n' "$1" >&2
    exit 1
  fi
}

verify_sha256() {
  file="$1"
  expected="$2"
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  else
    printf 'Error: neither sha256sum nor shasum is available to verify the download.\n' >&2
    exit 1
  fi
  if [ "$actual" != "$expected" ]; then
    printf 'Error: SHA-256 mismatch for %s!\n  Expected: %s\n  Actual:   %s\n' \
      "$file" "$expected" "$actual" >&2
    exit 1
  fi
  printf 'Verified SHA-256: %s\n' "$actual"
}

run_as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    printf 'Error: root privileges (or sudo) are required to install the system package.\n' >&2
    exit 1
  fi
}

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin)
    case "$ARCH" in
      arm64|aarch64) ;;
      *)
        printf 'Teyrin for macOS requires Apple silicon (M1 or later). Detected: %s.\n' "$ARCH" >&2
        exit 1
        ;;
    esac
    FILENAME="Teyrin-${TEYRIN_VERSION}-mac-arm64.dmg"
    EXPECTED_SHA="$SHA_MAC_ARM64"
    DOWNLOAD_URL="${BASE_URL}/${FILENAME}"

    if [ "$DRY_RUN" -eq 1 ]; then
      printf 'Teyrin %s (macOS Apple silicon)\n' "$TEYRIN_VERSION"
      printf '  URL:    %s\n' "$DOWNLOAD_URL"
      printf '  SHA256: %s\n' "$EXPECTED_SHA"
      printf '  Target: /Applications/Teyrin.app\n'
      printf '  Tip:    brew install --cask theyorkshirecoder/teyrin/teyrin\n'
      exit 0
    fi

    need_cmd curl
    need_cmd hdiutil
    need_cmd ditto

    TMP_DIR="$(mktemp -d)"
    MOUNT_DIR="${TMP_DIR}/mnt"
    mkdir -p "$MOUNT_DIR"
    PKG_PATH="${TMP_DIR}/${FILENAME}"

    printf 'Downloading Teyrin %s for macOS (Apple silicon)...\n' "$TEYRIN_VERSION"
    curl -fL --progress-bar --proto '=https' --tlsv1.2 "$DOWNLOAD_URL" -o "$PKG_PATH"
    verify_sha256 "$PKG_PATH" "$EXPECTED_SHA"

    printf 'Installing Teyrin.app into /Applications...\n'
    hdiutil attach "$PKG_PATH" -nobrowse -readonly -mountpoint "$MOUNT_DIR" -quiet
    if [ ! -d "${MOUNT_DIR}/Teyrin.app" ]; then
      printf 'Error: Teyrin.app was not found inside the disk image.\n' >&2
      exit 1
    fi
    if [ -w "/Applications" ]; then
      rm -rf "/Applications/Teyrin.app"
      ditto "${MOUNT_DIR}/Teyrin.app" "/Applications/Teyrin.app"
    else
      run_as_root rm -rf "/Applications/Teyrin.app"
      run_as_root ditto "${MOUNT_DIR}/Teyrin.app" "/Applications/Teyrin.app"
    fi
    printf 'Installed Teyrin %s to /Applications/Teyrin.app\n' "$TEYRIN_VERSION"
    printf 'Open it with: open -a Teyrin\n'
    ;;

  Linux)
    if command -v apt-get >/dev/null 2>&1; then
      PKG_MGR="apt"
      case "$ARCH" in
        x86_64|amd64)
          FILENAME="Teyrin-${TEYRIN_VERSION}-linux-amd64.deb"
          EXPECTED_SHA="$SHA_LINUX_AMD64_DEB"
          ;;
        aarch64|arm64)
          FILENAME="Teyrin-${TEYRIN_VERSION}-linux-arm64.deb"
          EXPECTED_SHA="$SHA_LINUX_ARM64_DEB"
          ;;
        *)
          printf 'Unsupported Linux architecture: %s\n' "$ARCH" >&2
          exit 1
          ;;
      esac
    elif command -v dnf >/dev/null 2>&1 || command -v zypper >/dev/null 2>&1; then
      if command -v dnf >/dev/null 2>&1; then
        PKG_MGR="dnf"
      else
        PKG_MGR="zypper"
      fi
      case "$ARCH" in
        x86_64|amd64)
          FILENAME="Teyrin-${TEYRIN_VERSION}-linux-x86_64.rpm"
          EXPECTED_SHA="$SHA_LINUX_X64_RPM"
          ;;
        aarch64|arm64)
          FILENAME="Teyrin-${TEYRIN_VERSION}-linux-aarch64.rpm"
          EXPECTED_SHA="$SHA_LINUX_ARM64_RPM"
          ;;
        *)
          printf 'Unsupported Linux architecture: %s\n' "$ARCH" >&2
          exit 1
          ;;
      esac
    else
      printf 'No supported Linux package manager (apt-get, dnf, or zypper) was detected.\n' >&2
      printf 'Download .deb or .rpm packages manually at https://teyrin.app/download#linux\n' >&2
      exit 1
    fi

    DOWNLOAD_URL="${BASE_URL}/${FILENAME}"

    if [ "$DRY_RUN" -eq 1 ]; then
      printf 'Teyrin %s (Linux %s via %s)\n' "$TEYRIN_VERSION" "$ARCH" "$PKG_MGR"
      printf '  URL:    %s\n' "$DOWNLOAD_URL"
      printf '  SHA256: %s\n' "$EXPECTED_SHA"
      exit 0
    fi

    need_cmd curl
    TMP_DIR="$(mktemp -d)"
    PKG_PATH="${TMP_DIR}/${FILENAME}"

    printf 'Downloading Teyrin %s (%s)...\n' "$TEYRIN_VERSION" "$FILENAME"
    curl -fL --progress-bar --proto '=https' --tlsv1.2 "$DOWNLOAD_URL" -o "$PKG_PATH"
    verify_sha256 "$PKG_PATH" "$EXPECTED_SHA"

    printf 'Installing %s via %s...\n' "$FILENAME" "$PKG_MGR"
    case "$PKG_MGR" in
      apt)
        run_as_root apt-get update -qq
        run_as_root apt-get install -y "$PKG_PATH"
        ;;
      dnf)
        run_as_root dnf install -y "$PKG_PATH"
        ;;
      zypper)
        run_as_root zypper --non-interactive install --allow-unsigned-rpm "$PKG_PATH"
        ;;
    esac
    printf 'Installed Teyrin %s. Launch it from your application menu or run: teyrin\n' "$TEYRIN_VERSION"
    ;;

  *)
    printf 'Unsupported operating system: %s\n' "$OS" >&2
    printf 'See https://teyrin.app/download for available platforms.\n' >&2
    exit 1
    ;;
esac
