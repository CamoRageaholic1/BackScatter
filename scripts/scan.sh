#!/bin/sh
# Trivy scan of this repository, and of an image when one is named:   npm run scan   or   npm run scan -- backscatter-api:tag
#
#   repository:  vulnerabilities in the lockfile's packages, secrets in the files, misconfigurations (Dockerfile, Kubernetes
#                templates, workflow); HIGH and CRITICAL fail the run
#   image:       vulnerabilities (OS packages and npm packages) and secrets, HIGH and CRITICAL fail the run
#
# It never passes silently: no Trivy on the PATH is exit 127 with a message, a Trivy of another version than
# TRIVY_EXPECT_VERSION (when that is set; CI sets it) is exit 1, and any finding or Trivy error is Trivy's own nonzero exit.
# Trivy downloads its vulnerability database on first use, so it needs network access to a container registry mirror.
# The ignored folders hold local secrets or generated output and are not repository content.
set -eu
cd "$(dirname "$0")/.."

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

SEVERITY=HIGH,CRITICAL

echo "scan: repository (vulnerabilities, secrets, misconfigurations)"
trivy fs --scanners vuln,secret,misconfig --severity "$SEVERITY" --exit-code 1 --skip-version-check \
  --skip-dirs node_modules,dist,coverage,.git,.claude,.claude-flow,.swarm,secrets,config,deploy/eks/.build \
  --skip-files .env \
  .

if [ "$#" -ge 1 ]; then
  echo "scan: image $1 (vulnerabilities, secrets)"
  trivy image --scanners vuln,secret --severity "$SEVERITY" --exit-code 1 --skip-version-check "$1"
else
  echo "scan: no image named, the image was not scanned (npm run scan -- <image>)"
fi
echo "scan: done, no HIGH or CRITICAL finding"
