#!/bin/sh
# Trivy scan of this repository, and of an image when one is named.
#   npm run scan                           repository only (what the CI workflow's scan job runs on each change, once Actions is on)
#   npm run scan -- backscatter-api:tag    repository, then the image, at the per-change thresholds
#   npm run scan -- --release IMAGE        repository, then the image at the release thresholds (the release checklist)
#
# What fails each run:
#   repository   vulnerabilities in the lockfile's packages: HIGH and CRITICAL.
#                secrets and misconfigurations (Dockerfile, Kubernetes templates, workflow): every severity.
#   image        vulnerabilities (OS and npm packages): HIGH and CRITICAL.   secrets: every severity.
#   --release    the image's vulnerabilities at every severity, but only those with a fix published (--ignore-unfixed), so a
#                finding means "upgrade something", not "wait for a vendor". The repository part is the same as above.
# The per-change image scan stays at HIGH and CRITICAL so that a medium OS finding in the base image does not turn the build
# red on an unrelated commit; the release scan is where those are read and cleared.
#
# It never passes silently: no Trivy on the PATH is exit 127 with a message, a Trivy of another version than
# TRIVY_EXPECT_VERSION (when that is set; CI sets it) is exit 1, a bad argument is exit 2, and any finding or Trivy error is
# Trivy's own nonzero exit. Trivy downloads its vulnerability database on first use, so it needs network access to a container
# registry mirror. Trivy does not assess the OpenSSL and zlib compiled into the Node binary; see docs/docker.md.
# The ignored folders hold local secrets or generated output and are not repository content.
set -eu
cd "$(dirname "$0")/.."

release=0
image=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --release) release=1 ;;
    -*) echo "scan: unknown option $1 (usage: scan.sh [--release] [IMAGE])" >&2; exit 2 ;;
    *)
      if [ -n "$image" ]; then echo "scan: more than one image named (usage: scan.sh [--release] [IMAGE])" >&2; exit 2; fi
      image="$1"
      ;;
  esac
  shift
done
if [ "$release" -eq 1 ] && [ -z "$image" ]; then
  echo "scan: --release needs an image name (usage: scan.sh --release IMAGE)" >&2
  exit 2
fi

if ! command -v trivy >/dev/null 2>&1; then
  echo "scan: trivy is not installed or not on the PATH, so nothing was scanned. Install it (https://trivy.dev) and run again." >&2
  exit 127
fi

have="$(trivy --version | sed -n '1s/^Version: *//p')"
echo "scan: trivy ${have:-unknown}"
if [ -n "${TRIVY_EXPECT_VERSION:-}" ] && [ "$have" != "$TRIVY_EXPECT_VERSION" ]; then
  echo "scan: expected trivy $TRIVY_EXPECT_VERSION, found ${have:-unknown}" >&2
  exit 1
fi

SKIP_DIRS=node_modules,dist,coverage,.git,.claude,.claude-flow,.swarm,secrets,config,deploy/eks/.build
# The filled-in secret files beside their .example files hold real keys and the OIDC client secret: never read them.
SKIP_FILES=.env,deploy/eks/secrets.env,deploy/eks/oidc.env

echo "scan: repository vulnerabilities (HIGH and CRITICAL)"
trivy fs --scanners vuln --severity HIGH,CRITICAL --exit-code 1 --skip-version-check \
  --skip-dirs "$SKIP_DIRS" --skip-files "$SKIP_FILES" \
  .

echo "scan: repository secrets and misconfigurations (every severity)"
trivy fs --scanners secret,misconfig --exit-code 1 --skip-version-check \
  --skip-dirs "$SKIP_DIRS" --skip-files "$SKIP_FILES" \
  .

if [ -z "$image" ]; then
  echo "scan: no image named, the image was not scanned (npm run scan -- <image>)"
  echo "scan: done, repository clean"
  exit 0
fi

if [ "$release" -eq 1 ]; then
  echo "scan: image $image vulnerabilities (every severity, fixes published only)"
  trivy image --scanners vuln --ignore-unfixed --exit-code 1 --skip-version-check "$image"
else
  echo "scan: image $image vulnerabilities (HIGH and CRITICAL)"
  trivy image --scanners vuln --severity HIGH,CRITICAL --exit-code 1 --skip-version-check "$image"
fi
echo "scan: image $image secrets (every severity)"
trivy image --scanners secret --exit-code 1 --skip-version-check "$image"

echo "scan: done, repository and image clean"
