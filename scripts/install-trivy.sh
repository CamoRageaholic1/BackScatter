#!/bin/sh
# Installs a pinned Trivy for CI (Linux x86_64 or arm64): downloads the release archive for TRIVY_VERSION, checks its sha256
# against the value recorded below for that version and architecture, and installs only when they match. Prints the directory
# it put `trivy` in.
#   TRIVY_VERSION=0.76.1 sh scripts/install-trivy.sh [dir]
#
# A version with no recorded hash fails: it never installs unverified. To move to a new version, take the two Linux lines
# (trivy_<version>_Linux-64bit.tar.gz and trivy_<version>_Linux-ARM64.tar.gz) from that release's own checksum list
# (trivy_<version>_checksums.txt on the release page), add them to `recorded_sha` below, and change TRIVY_VERSION in
# .forgejo/workflows/ci.yml in the same commit.
#
# Optional overrides: TRIVY_SHA256 replaces the recorded hash (the repository variable of the same name feeds it in CI);
# TRIVY_ASSET_ARCH (Linux-64bit or Linux-ARM64) replaces the detected architecture; TRIVY_DOWNLOAD_URL replaces the release
# URL (for testing this script against a local file); TRIVY_PRINT_EXPECTED=1 prints the hash it would check and stops.
set -eu

# Recorded 2026-11-27 from the checksum list of the Trivy 0.76.1 release itself.
recorded_sha() { # version asset-arch
  case "$1:$2" in
    0.76.1:Linux-64bit) echo c7cbe3137fb8a48a17574bede3dd6beb16742d1e9772929940fc90082c39d9c0 ;;
    0.76.1:Linux-ARM64) echo e174dff2a6dba5e3ae41f8d0537a6324405bd08132497340304c6b20e0f16a1f ;;
    *) echo "" ;;
  esac
}

: "${TRIVY_VERSION:?TRIVY_VERSION is not set}"

arch="${TRIVY_ASSET_ARCH:-}"
if [ -z "$arch" ]; then
  if [ -z "${TRIVY_DOWNLOAD_URL:-}" ] && [ "$(uname -s)" != "Linux" ]; then
    echo "install-trivy: only Linux is supported (found $(uname -s))" >&2
    exit 1
  fi
  case "$(uname -m)" in
    x86_64|amd64) arch=Linux-64bit ;;
    aarch64|arm64) arch=Linux-ARM64 ;;
    *) echo "install-trivy: no recorded hash for architecture $(uname -m)" >&2; exit 1 ;;
  esac
fi

expected="${TRIVY_SHA256:-$(recorded_sha "$TRIVY_VERSION" "$arch")}"
if [ -z "$expected" ]; then
  echo "install-trivy: no recorded sha256 for trivy $TRIVY_VERSION $arch. Add it to scripts/install-trivy.sh from the release's checksum list. Nothing was downloaded or scanned." >&2
  exit 1
fi
if [ "${TRIVY_PRINT_EXPECTED:-}" = 1 ]; then
  echo "$expected"
  exit 0
fi

dest="${1:-$HOME/.local/bin}"
work="$(mktemp -d "${TMPDIR:-/tmp}/install-trivy.XXXXXX")"
trap 'rm -rf "$work"' EXIT
archive="trivy_${TRIVY_VERSION}_${arch}.tar.gz"

url="${TRIVY_DOWNLOAD_URL:-https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/${archive}}"
curl -fsSL --retry 3 -o "$work/$archive" "$url"
echo "${expected}  $work/$archive" | sha256sum -c - >&2
mkdir -p "$dest"
tar -xzf "$work/$archive" -C "$work" trivy
install -m 0755 "$work/trivy" "$dest/trivy"
echo "$dest"
