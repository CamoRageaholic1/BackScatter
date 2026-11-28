#!/bin/sh
# Installs a pinned Trivy for CI (Linux, 64-bit): downloads the release archive for TRIVY_VERSION, checks its sha256 against
# TRIVY_SHA256 and refuses to continue when they differ or when TRIVY_SHA256 is not set. Prints the directory it put `trivy` in.
#   TRIVY_VERSION=0.76.1 TRIVY_SHA256=<sha256 of trivy_0.76.1_Linux-64bit.tar.gz> sh scripts/install-trivy.sh [dir]
# Take the hash from the release's own checksums file (trivy_<version>_checksums.txt, the Linux-64bit line) and keep it in the
# repository variable TRIVY_SHA256 next to the version in the workflow; a new version needs a new hash.
# TRIVY_DOWNLOAD_URL replaces the release URL (for testing this script against a local file).
set -eu

: "${TRIVY_VERSION:?TRIVY_VERSION is not set}"
if [ -z "${TRIVY_SHA256:-}" ]; then
  echo "install-trivy: TRIVY_SHA256 is not set. Set the repository variable to the sha256 of trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz from the release's checksums file. Nothing was downloaded or scanned." >&2
  exit 1
fi
if [ -z "${TRIVY_DOWNLOAD_URL:-}" ] && [ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]; then
  echo "install-trivy: only Linux x86_64 is pinned (found $(uname -s)-$(uname -m))" >&2
  exit 1
fi

dest="${1:-$HOME/.local/bin}"
work="$(mktemp -d "${TMPDIR:-/tmp}/install-trivy.XXXXXX")"
trap 'rm -rf "$work"' EXIT
archive="trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz"

url="${TRIVY_DOWNLOAD_URL:-https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}/${archive}}"
curl -fsSL --retry 3 -o "$work/$archive" "$url"
echo "${TRIVY_SHA256}  $work/$archive" | sha256sum -c - >&2
mkdir -p "$dest"
tar -xzf "$work/$archive" -C "$work" trivy
install -m 0755 "$work/trivy" "$dest/trivy"
echo "$dest"
