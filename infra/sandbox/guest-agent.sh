#!/bin/bash
# The only guest entrypoint used by the Teyrin sandbox host adapter.
set -eu

readonly AGENT_VERSION="2026-08-11"
readonly JOB_ROOT="/var/lib/teyrin/jobs"
readonly MAX_INPUT_BYTES=65536

fail() {
  printf '%s\n' "{\"ok\":false,\"error\":\"$1\"}"
  exit 1
}

case "${1:-}" in
  --version)
    printf '%s\n' "{\"agentVersion\":\"${AGENT_VERSION}\",\"ok\":true}"
    exit 0
    ;;
  --run)
    shift
    ;;
  *)
    fail "unsupported guest-agent invocation"
    ;;
esac

[ "$(id -u)" -ne 0 ] || fail "guest agent must not run as root"
[ "$#" -eq 3 ] || fail "invalid recipe envelope"

recipe="$1"
job_id="$2"
input_base64="$3"

case "$recipe" in
  document.text-normalise-v1) ;;
  *) fail "unsupported sandbox recipe" ;;
esac

case "$job_id" in
  *[!A-Za-z0-9._-]* | '') fail "invalid job identifier" ;;
esac

[ "${#input_base64}" -le "$MAX_INPUT_BYTES" ] || fail "sandbox input exceeds limit"

umask 077
ulimit -t 5
ulimit -v 131072
ulimit -u 32

job_dir="$(mktemp -d "${JOB_ROOT}/${job_id}.XXXXXX")"
cleanup() {
  rm -rf -- "$job_dir"
}
trap cleanup EXIT HUP INT TERM

printf '%s' "$input_base64" | base64 --decode >"${job_dir}/input.txt" 2>/dev/null || fail "invalid input encoding"
input_bytes="$(wc -c <"${job_dir}/input.txt")"
[ "$input_bytes" -le "$MAX_INPUT_BYTES" ] || fail "decoded sandbox input exceeds limit"

# This is a deliberately offline document transformation: normalise line
# endings while retaining text only within the disposable overlay.
tr -d '\r' <"${job_dir}/input.txt" >"${job_dir}/normalised.txt"
output_bytes="$(wc -c <"${job_dir}/normalised.txt")"
output_hash="$(sha256sum "${job_dir}/normalised.txt" | awk '{print $1}')"

printf '%s\n' "{\"agentVersion\":\"${AGENT_VERSION}\",\"commandAudit\":[\"document.text-normalise-v1\"],\"fileChanges\":[{\"path\":\"normalised.txt\",\"sha256\":\"${output_hash}\",\"sizeBytes\":${output_bytes}}],\"ok\":true,\"outputBase64\":\"$(base64 -w 0 "${job_dir}/normalised.txt")\",\"recipe\":\"${recipe}\"}"
