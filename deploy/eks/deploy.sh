#!/usr/bin/env bash
# backscatter-api on EKS, behind an Application Load Balancer that signs people in with Entra ID or Google.
# Full walkthrough: docs/eks.md.
#
#   ./deploy.sh image    build the image for PLATFORM and push it to ECR (creates the repository once)
#   ./deploy.sh apply    render .build/ from templates/ and the .env files, then kubectl apply -k .build
#   ./deploy.sh arn      after the first apply: look up the ALB's ARN and write it to site.env
#   ./deploy.sh check    the ALB sends a signed-out browser to sign-in, and the pod refuses unsigned requests
#   ./deploy.sh render   only render .build/ (to read it or diff it)
#
# Settings, each copied from its .example and gitignored:
#   site.env     where it runs (region, hostname, certificate, who signs in, trace volume, optional NetworkPolicy)
#   config.env   service settings
#   secrets.env  Bedrock or Anthropic key, optional API keys
#   oidc.env     the ALB's OIDC client (clientID, clientSecret)
set -euo pipefail
cd "$(dirname "$0")"

die() { echo "deploy.sh: $*" >&2; exit 1; }
need_file() { [ -f "$1" ] || die "missing $1: cp $1.example $1 and fill it in (docs/eks.md)"; }
need_cmd() { command -v "$1" >/dev/null 2>&1 || die "needs $1 on the PATH"; }
esc() { printf '%s' "$1" | sed -e 's/[|&\\]/\\&/g'; }

need_file site.env
set -a
# shellcheck disable=SC1091
. ./site.env
set +a

NAMESPACE=${NAMESPACE:-backscatter}
LB_NAME=${LB_NAME:-backscatter}
PLATFORM=${PLATFORM:-linux/amd64}
SESSION_HOURS=${SESSION_HOURS:-12}
SCHEME=${SCHEME:-internet-facing}
STORAGE_CLASS=${STORAGE_CLASS-gp3}
STORAGE_SIZE=${STORAGE_SIZE:-10Gi}
NETWORK_POLICY=${NETWORK_POLICY:-false}
ALB_CIDRS=${ALB_CIDRS:-}
IMAGE_REPO=${IMAGE_REPO:-${AWS_ACCOUNT_ID:-}.dkr.ecr.${AWS_REGION:-}.amazonaws.com/backscatter-api}
if [ -z "${IMAGE_TAG:-}" ]; then
  IMAGE_TAG=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' ../../package.json | head -n 1)
  [ -n "$IMAGE_TAG" ] || die "set IMAGE_TAG in site.env"
fi

check_site() {
  [ -n "${AWS_REGION:-}" ] && [ -n "${AWS_ACCOUNT_ID:-}" ] || die "set AWS_REGION and AWS_ACCOUNT_ID in site.env"
  printf '%s' "${PUBLIC_HOST:-}" | grep -Eq '^[a-z0-9.-]+\.[a-z]{2,}$' || die "PUBLIC_HOST must be the DNS name people open, e.g. backscatter.example.com"
  printf '%s' "${CERT_ARN:-}" | grep -Eq '^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate/[0-9a-f-]+$' || die "CERT_ARN must be an ACM certificate ARN"
  case "$SCHEME" in internet-facing|internal) ;; *) die "SCHEME must be internet-facing or internal" ;; esac
  printf '%s' "$SESSION_HOURS" | grep -Eq '^[0-9]{1,3}$' || die "SESSION_HOURS must be a whole number of hours"
  printf '%s' "$LB_NAME" | grep -Eq '^[A-Za-z0-9-]{1,32}$' || die "LB_NAME: 32 letters, digits or - at most"
  printf '%s' "$STORAGE_SIZE" | grep -Eq '^[1-9][0-9]*(Mi|Gi|Ti)$' || die "STORAGE_SIZE must be a Kubernetes quantity such as 10Gi (Mi, Gi or Ti)"
  # Empty means the cluster's default class. A set name is a Kubernetes object name.
  [ -z "$STORAGE_CLASS" ] || printf '%s' "$STORAGE_CLASS" | grep -Eq '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$' || die "STORAGE_CLASS must be a storage class name (e.g. gp3), or empty for the cluster default"
  case "$NETWORK_POLICY" in true|false) ;; *) die "NETWORK_POLICY must be true or false" ;; esac
  if [ "$NETWORK_POLICY" = "true" ]; then
    [ -n "$ALB_CIDRS" ] || die "NETWORK_POLICY=true needs ALB_CIDRS: the CIDRs of the subnets the ALB runs in, comma separated (docs/eks.md)"
    local c
    for c in $(printf '%s' "$ALB_CIDRS" | tr ',' ' '); do
      printf '%s' "$c" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$' || die "ALB_CIDRS: '$c' is not an IPv4 CIDR like 10.0.10.0/28"
      case "$c" in 0.0.0.0/*) die "ALB_CIDRS must not contain 0.0.0.0/N: that lets every address in" ;; esac
    done
  fi
}

# The OIDC endpoints the ALB signs in with, and the issuer the service pins (AUTH_ALB_ISSUER).
idp() {
  case "${IDP:-entra}" in
    entra)
      printf '%s' "${ENTRA_TENANT_ID:-}" | grep -Eqi '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || die "ENTRA_TENANT_ID must be your tenant ID (a GUID)"
      local t="https://login.microsoftonline.com/${ENTRA_TENANT_ID}"
      ISSUER="$t/v2.0"
      IDP_LABEL="Microsoft Entra ID"
      IDP_JSON="{\"issuer\":\"$t/v2.0\",\"authorizationEndpoint\":\"$t/oauth2/v2.0/authorize\",\"tokenEndpoint\":\"$t/oauth2/v2.0/token\",\"userInfoEndpoint\":\"https://graph.microsoft.com/oidc/userinfo\",\"secretName\":\"alb-oidc\"}"
      EXTRA_DOMAINS=""
      ;;
    google)
      printf '%s' "${GOOGLE_DOMAIN:-}" | grep -Eq '^[a-z0-9.-]+\.[a-z]{2,}$' || die "IDP=google needs GOOGLE_DOMAIN, your Workspace domain"
      ISSUER="https://accounts.google.com"
      IDP_LABEL="Google Workspace"
      IDP_JSON='{"issuer":"https://accounts.google.com","authorizationEndpoint":"https://accounts.google.com/o/oauth2/v2/auth","tokenEndpoint":"https://oauth2.googleapis.com/token","userInfoEndpoint":"https://openidconnect.googleapis.com/v1/userinfo","secretName":"alb-oidc"}'
      EXTRA_DOMAINS="$GOOGLE_DOMAIN"
      ;;
    *) die "IDP must be entra or google" ;;
  esac
}

render() {
  check_site
  idp
  need_file config.env
  need_file secrets.env
  need_file oidc.env
  grep -Eq '^clientID=.+' oidc.env && grep -Eq '^clientSecret=.+' oidc.env || die "oidc.env needs clientID= and clientSecret= (the app registration)"
  # secrets.env is the last envFrom source, so a name there would win over the gate's ConfigMap: both files are checked.
  # (Names only: grep reads the start of each line and prints nothing.)
  local f
  for f in config.env secrets.env; do
    if grep -Eq '^(AUTH_MODE|AUTH_PROXY|AUTH_ALB_ARN|AUTH_ALB_ISSUER|AUTH_ALB_CLIENT_ID|TRUST_PROXY|ENVIRONMENT|PERSIST_DIR|ALLOW_INSECURE|AGENT_ALLOW_NON_AWS|AUTH_ALLOW_TEST_ENDPOINTS|AUTH_KEYS_URL)=' "$f"; then
      die "$f must not set AUTH_MODE, AUTH_PROXY, AUTH_ALB_ARN, AUTH_ALB_ISSUER, AUTH_ALB_CLIENT_ID, TRUST_PROXY, ENVIRONMENT or PERSIST_DIR (deploy.sh and the Deployment set them), or the test-only switches ALLOW_INSECURE, AGENT_ALLOW_NON_AWS, AUTH_ALLOW_TEST_ENDPOINTS and AUTH_KEYS_URL"
    fi
  done
  # The ALB writes its OIDC client ID into every signed header; the service checks it against this (AUTH_ALB_CLIENT_ID).
  ALB_CLIENT_ID=$(sed -n 's/^clientID=//p' oidc.env | head -n 1 | tr -d '\r')
  # (the length apart: the BSD grep on a Mac refuses a repetition count over 255)
  { [ "${#ALB_CLIENT_ID}" -ge 1 ] && [ "${#ALB_CLIENT_ID}" -le 256 ] && printf '%s' "$ALB_CLIENT_ID" | grep -Eq '^[!-~]+$'; } || die "oidc.env clientID must be 1 to 256 printable characters with no spaces"
  printf '%s' "$ALB_CLIENT_ID" | grep -q ',' && die "oidc.env clientID must not contain a comma"

  local replicas=1
  if [ -z "${ALB_ARN:-}" ]; then
    replicas=0
    echo "No ALB_ARN yet: rendering with 0 replicas. After this apply creates the ALB, run ./deploy.sh arn, then ./deploy.sh apply again."
  fi

  # /.well-known/security.txt (RFC 9116) is always open: researchers must reach it without signing in.
  local open_paths="          - path: /.well-known/security.txt
            pathType: Exact
            backend:
              service:
                name: backscatter-api
                port:
                  name: http
" open_resource=""
  if [ "${OPEN_MCP:-false}" = "true" ]; then
    open_paths="${open_paths}          - path: /mcp
            pathType: Exact
            backend:
              service:
                name: backscatter-api
                port:
                  name: http
"
  fi
  [ -n "$open_paths" ] && open_resource="  - ingress-open.yaml"

  # The trace volume's class line (left out for the cluster default) and the optional NetworkPolicy.
  local storage_class_line="" netpol_resource="" cidr_entries="" c
  [ -z "$STORAGE_CLASS" ] || storage_class_line="  storageClassName: $STORAGE_CLASS"
  if [ "$NETWORK_POLICY" = "true" ]; then
    netpol_resource="  - networkpolicy.yaml"
    for c in $(printf '%s' "$ALB_CIDRS" | tr ',' ' '); do
      cidr_entries="${cidr_entries}        - ipBlock:
            cidr: $c
"
    done
  fi

  rm -rf .build
  mkdir -p .build
  chmod 700 .build
  local f
  for f in templates/*.yaml; do
    sed -e "s|@NAMESPACE@|$(esc "$NAMESPACE")|g" \
        -e "s|@LB_NAME@|$(esc "$LB_NAME")|g" \
        -e "s|@SCHEME@|$(esc "$SCHEME")|g" \
        -e "s|@CERT_ARN@|$(esc "$CERT_ARN")|g" \
        -e "s|@HOSTNAME@|$(esc "$PUBLIC_HOST")|g" \
        -e "s|@IDP_JSON@|$(esc "$IDP_JSON")|g" \
        -e "s|@IDP_LABEL@|$(esc "$IDP_LABEL")|g" \
        -e "s|@SESSION_SECONDS@|$((SESSION_HOURS * 3600))|g" \
        -e "s|@IMAGE_REPO@|$(esc "$IMAGE_REPO")|g" \
        -e "s|@IMAGE_TAG@|$(esc "$IMAGE_TAG")|g" \
        -e "s|@REPLICAS@|$replicas|g" \
        -e "s|@STORAGE_SIZE@|$(esc "$STORAGE_SIZE")|g" \
        "$f" > ".build/$(basename "$f")"
  done
  # Multi-line blocks: replace the marker lines.
  OPEN_PATHS="$open_paths" awk '{ if ($0 == "@OPEN_PATHS@") printf "%s", ENVIRON["OPEN_PATHS"]; else print }' .build/ingress-open.yaml > .build/ingress-open.tmp && mv .build/ingress-open.tmp .build/ingress-open.yaml
  OPEN_RESOURCE="$open_resource" awk '{ if ($0 == "@OPEN_RESOURCE@") { if (ENVIRON["OPEN_RESOURCE"] != "") print ENVIRON["OPEN_RESOURCE"] } else print }' .build/kustomization.yaml > .build/k.tmp && mv .build/k.tmp .build/kustomization.yaml
  [ -n "$open_paths" ] || rm .build/ingress-open.yaml
  STORAGE_CLASS_LINE="$storage_class_line" awk '{ if ($0 == "@STORAGE_CLASS_LINE@") { if (ENVIRON["STORAGE_CLASS_LINE"] != "") print ENVIRON["STORAGE_CLASS_LINE"] } else print }' .build/pvc.yaml > .build/pvc.tmp && mv .build/pvc.tmp .build/pvc.yaml
  NETPOL_RESOURCE="$netpol_resource" awk '{ if ($0 == "@NETPOL_RESOURCE@") { if (ENVIRON["NETPOL_RESOURCE"] != "") print ENVIRON["NETPOL_RESOURCE"] } else print }' .build/kustomization.yaml > .build/k.tmp && mv .build/k.tmp .build/kustomization.yaml
  if [ "$NETWORK_POLICY" = "true" ]; then
    CIDR_ENTRIES="$cidr_entries" awk '{ if ($0 == "@ALB_CIDR_ENTRIES@") printf "%s", ENVIRON["CIDR_ENTRIES"]; else print }' .build/networkpolicy.yaml > .build/np.tmp && mv .build/np.tmp .build/networkpolicy.yaml
  else
    rm -f .build/networkpolicy.yaml
  fi

  # What the service must check: this ALB, this identity provider.
  {
    echo "AUTH_ALB_ARN=${ALB_ARN:-}"
    echo "AUTH_ALB_ISSUER=$ISSUER"
    echo "AUTH_ALB_CLIENT_ID=$ALB_CLIENT_ID"
    if [ -n "$EXTRA_DOMAINS" ] && ! grep -Eq '^AUTH_ALLOWED_DOMAINS=.+' config.env; then echo "AUTH_ALLOWED_DOMAINS=$EXTRA_DOMAINS"; fi
  } > .build/gate.env
  cp config.env .build/config.env
  (umask 077; cp secrets.env .build/secrets.env; cp oidc.env .build/oidc.env)
  if grep -q '@[A-Z_]*@' .build/*.yaml; then die "unfilled placeholder in .build: $(grep -ho '@[A-Z_]*@' .build/*.yaml | sort -u | tr '\n' ' ')"; fi
  echo "Rendered .build/ (image $IMAGE_REPO:$IMAGE_TAG, $IDP_LABEL, https://$PUBLIC_HOST, replicas $replicas, trace volume ${STORAGE_SIZE} class ${STORAGE_CLASS:-<cluster default>}, NetworkPolicy $NETWORK_POLICY)."
}

case "${1:-}" in
  render)
    render
    ;;
  apply)
    need_cmd kubectl
    render
    kubectl apply -k .build
    echo
    echo "ALB address (can take a few minutes): kubectl -n $NAMESPACE get ingress backscatter"
    [ -n "${ALB_ARN:-}" ] || echo "Then: ./deploy.sh arn && ./deploy.sh apply"
    ;;
  arn)
    need_cmd aws
    arn=$(aws elbv2 describe-load-balancers --region "$AWS_REGION" --names "$LB_NAME" --query 'LoadBalancers[0].LoadBalancerArn' --output text)
    printf '%s' "$arn" | grep -Eq '^arn:aws[a-z-]*:elasticloadbalancing:' || die "no load balancer named $LB_NAME in $AWS_REGION yet (is the ingress created? kubectl -n $NAMESPACE describe ingress backscatter)"
    tmp=$(mktemp)
    if grep -q '^ALB_ARN=' site.env; then sed -e "s|^ALB_ARN=.*|ALB_ARN=$(esc "$arn")|" site.env > "$tmp"; else { cat site.env; echo "ALB_ARN=$arn"; } > "$tmp"; fi
    cat "$tmp" > site.env && rm -f "$tmp"
    echo "ALB_ARN=$arn written to site.env. Next: ./deploy.sh apply"
    ;;
  image)
    need_cmd aws
    need_cmd docker
    check_site
    registry="${IMAGE_REPO%%/*}"
    repo="${IMAGE_REPO#*/}"
    aws ecr describe-repositories --region "$AWS_REGION" --repository-names "$repo" >/dev/null 2>&1 ||
      aws ecr create-repository --region "$AWS_REGION" --repository-name "$repo" --image-tag-mutability IMMUTABLE --image-scanning-configuration scanOnPush=true >/dev/null
    aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$registry"
    docker buildx build --platform "$PLATFORM" -t "$IMAGE_REPO:$IMAGE_TAG" --push ../..
    echo "Pushed $IMAGE_REPO:$IMAGE_TAG"
    ;;
  check)
    need_cmd kubectl
    need_cmd curl
    code=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "https://$PUBLIC_HOST/v1/status" || true)
    echo "Signed-out browser, https://$PUBLIC_HOST/v1/status: $code"
    case "$code" in 302\ https://login.microsoftonline.com/*|302\ https://accounts.google.com/*) echo "  ok: the ALB sends it to sign-in" ;; *) echo "  NOT OK: expected a 302 to the sign-in page" ;; esac
    code=$(curl -s -o /dev/null -w '%{http_code}' "https://$PUBLIC_HOST/.well-known/security.txt" || true)
    echo "Signed-out browser, https://$PUBLIC_HOST/.well-known/security.txt: $code"
    case "$code" in 200) echo "  ok: the security contact is public" ;; *) echo "  NOT OK: expected 200 without sign-in" ;; esac
    kubectl -n "$NAMESPACE" port-forward deploy/backscatter-api 18080:8080 >/dev/null 2>&1 &
    pf=$!
    trap 'kill $pf 2>/dev/null || true' EXIT
    sleep 3
    body=$(curl -s -H 'x-amzn-oidc-data: eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.AAAA' http://127.0.0.1:18080/v1/status || true)
    echo "Pod directly, with a forged ALB header: $(printf '%s' "$body" | head -c 160)"
    case "$body" in *signin_required*) echo "  ok: the service refuses it" ;; *) echo "  NOT OK: expected signin_required" ;; esac
    ;;
  *)
    sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
