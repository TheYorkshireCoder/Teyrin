#!/usr/bin/env bash
# Build the Teyrin Android companion and install it on a connected phone.
# Prefer `corepack pnpm android:deliver` (or `--adb`) for owner deliveries so
# signing-key pinning, package ID, launcher icons, and version bumps are checked.
# macOS/Linux counterpart of install-android.ps1.
# Usage: ./scripts/install-android.sh [--release] [--device SERIAL] [--skip-build] [--no-launch]
set -euo pipefail

release=0; device=""; skip_build=0; no_launch=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release) release=1 ;;
    --device) device="${2:?--device needs a serial}"; shift ;;
    --skip-build) skip_build=1 ;;
    --no-launch) no_launch=1 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
android_dir="$repo_root/apps/android"

sdk_root="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [[ -z "$sdk_root" || ! -d "$sdk_root" ]]; then
  for candidate in \
    "$HOME/Library/Android/sdk" \
    "/opt/homebrew/share/android-commandlinetools" \
    "/usr/local/share/android-commandlinetools"
  do
    if [[ -d "$candidate" ]]; then
      sdk_root="$candidate"
      break
    fi
  done
fi
if [[ -z "$sdk_root" || ! -d "$sdk_root" ]]; then
  echo "ANDROID_HOME is not set and no Android SDK was found in ~/Library/Android/sdk or Homebrew." >&2
  exit 1
fi
export ANDROID_HOME="$sdk_root" ANDROID_SDK_ROOT="$sdk_root"
adb="$sdk_root/platform-tools/adb"
[[ -x "$adb" ]] || { echo "adb not found at $adb" >&2; exit 1; }

if [[ $skip_build -eq 0 ]]; then
  task=$([[ $release -eq 1 ]] && echo assembleRelease || echo assembleDebug)
  echo "Building Teyrin Android companion ($task)..."
  (cd "$android_dir" && ./gradlew "$task" --no-daemon)
fi

if [[ $release -eq 1 ]]; then
  apk="$android_dir/app/build/outputs/apk/release/app-release-unsigned.apk"
else
  apk="$android_dir/app/build/outputs/apk/debug/app-debug.apk"
fi
[[ -f "$apk" ]] || { echo "APK not found at $apk" >&2; exit 1; }

connected=()
while read -r serial state; do
  [[ "$state" == "device" ]] && connected+=("$serial")
done < <("$adb" devices | tail -n +2)

if [[ ${#connected[@]} -eq 0 ]]; then
  cat <<'MSG'

No Android phone or emulator is currently connected over ADB.
To install on your physical Android phone:
  1. Open Settings -> About phone and tap Build number 7 times to enable Developer options.
  2. In Developer options, switch on USB debugging (or Wireless debugging and pair with 'adb pair <ip:port>').
  3. Connect your phone, accept the RSA prompt on it, and re-run ./scripts/install-android.sh.
MSG
  exit 1
fi

target="${device:-${connected[0]}}"
if [[ ! " ${connected[*]} " == *" $target "* ]]; then
  echo "Requested device '$target' is not connected. Available: ${connected[*]}" >&2
  exit 1
fi

echo "Installing Teyrin APK onto $target..."
"$adb" -s "$target" install -r "$apk"

if [[ $no_launch -eq 0 ]]; then
  echo "Launching Teyrin on $target..."
  "$adb" -s "$target" shell am start -n "com.teyrin.companion/.MainActivity"
fi
echo "Done! Teyrin Android companion is installed on $target."
