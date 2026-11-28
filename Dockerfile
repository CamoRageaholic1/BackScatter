# backscatter-api: multi-stage build, non-root, runs with a read-only root filesystem.
#   docker build -t backscatter-api .
#   docker run --rm -p 127.0.0.1:8080:8080 --read-only --tmpfs /tmp -e API_KEYS=... backscatter-api
# The CLI is in the image as `bsx`:  docker run --rm ... backscatter-api bsx help
# Local use with secrets: see docker-compose.yml and docs/docker.md.
# Behind a TLS-inspecting proxy, pass its CA as a build secret (used for npm ci and the apk upgrade, never stored in a layer):
#   docker build --secret id=build_ca,src=/path/to/corp-ca.pem -t backscatter-api .

# Base image pinned by digest (the multi-arch index of node:22-alpine, read from the Docker Hub registry on 2026-11-27;
# a real `docker build` the same day resolved the tag to this same digest).
# The tag stays for people; the digest is what the build uses. The digest fixes the base, with one exception: three Alpine
# packages are upgraded in the runtime stage and float (see there). To move it, look the tag up again and change both stages:
#   curl -fsSI -H "Authorization: Bearer $(curl -fsS 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull' | jq -r .token)" \
#     -H 'Accept: application/vnd.oci.image.index.v1+json' https://registry-1.docker.io/v2/library/node/manifests/22-alpine | grep -i docker-content-digest
# (or `docker buildx imagetools inspect node:22-alpine`).
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=build_ca \
    if [ -s /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY vendor ./vendor
COPY scripts/third-party-notices.ts ./scripts/
# License texts for the few packages that ship none (read by the notices writer below).
COPY scripts/license-texts ./scripts/license-texts
# The license check runs in this stage, on the pruned tree and the notices written below, so an image that fails it is not built.
COPY scripts/check-licenses.mjs ./scripts/
# Prune first, then write the notices and the SBOM from what is left, so both list exactly the packages the image ships.
# The SBOM (CycloneDX JSON) is made by `npm sbom` on the pruned tree with devDependencies taken out of package.json: on a
# tree that still names dev packages `npm sbom` refuses (ESBOMPROBLEMS), and `npm sbom --omit=dev` on the full tree leaves
# out runtime packages that dev tools also use (semver, debug, cross-spawn: 10 of 167 at 2.3.2). The same package.json goes
# into the image; the runtime never reads devDependencies. scripts/check-sbom.mjs (the CI workflow runs it, once Actions is on) compares the SBOM with
# /app/node_modules. It covers the npm packages only: the Alpine and Node layers come from the base digest above, except the three
# Alpine packages that float (runtime stage), and `apk info -v` on the built image lists what the OS layer really carries.
RUN npx tsc -p tsconfig.json \
 && npm prune --omit=dev --no-audit --no-fund \
 && node -e 'const f=require("fs");const p=JSON.parse(f.readFileSync("package.json","utf8"));delete p.devDependencies;f.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")' \
 && npm sbom --sbom-format=cyclonedx --sbom-type=application > /app/sbom.cdx.json \
 && node dist/scripts/third-party-notices.js --out /app/THIRD-PARTY-NOTICES.txt \
 && node scripts/check-licenses.mjs --root /app --notices /app/THIRD-PARTY-NOTICES.txt

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runtime
LABEL org.opencontainers.image.title="backscatter-api" \
      org.opencontainers.image.description="OTDR .sor in, the fault along the fiber out. Deterministic trace analysis with an optional AI agent (Bedrock Mantle or the Anthropic API)."
ENV NODE_ENV=production \
    ENVIRONMENT=production \
    HOST=0.0.0.0 \
    PORT=8080
# The pinned base still carries three OS packages with published fixes: on 2026-11-28 a Trivy scan of the image found 7 medium
# and 4 low findings, all in OpenSSL 3.5.9-r0 (libcrypto3, libssl3) and zlib 1.3.2-r1, and the newest node:22-alpine was
# still this same digest. Node uses its own bundled OpenSSL and zlib, so the service does not load these libraries; they are
# upgraded so the image carries no package with a known fix outstanding.
# These three FLOAT: they take whatever is newest on the base's Alpine branch (3.24) when the image is built (3.5.9-r1 and
# 1.4-r0 on 2026-11-28), so the digest above no longer fixes the whole image. Their versions are NOT pinned on purpose: Alpine's
# branch repositories keep only the current version of a package, so a pin breaks the build the day Alpine replaces it and
# holds back the next fix. What an image carries is read from the built image (`apk info -v`), not from this file. Named
# packages only, so the rest of the base stays what the digest says. Remove this step when a newer base digest carries the fixes.
# The step needs the Alpine package mirror at build time. Behind a TLS-inspecting proxy it also reads the build secret:
# apk (apk-tools 3.0.9, read from its source, not tried behind a proxy) uses the default verify paths, which honour
# SSL_CERT_FILE and replace the public roots, so the secret is joined to the system bundle in a tmpfs and that file is used.
# Neither the secret nor the joined file is in a layer.
RUN --mount=type=secret,id=build_ca \
    --mount=type=tmpfs,target=/run/bundle \
    set -eu; \
    if [ -s /run/secrets/build_ca ]; then \
      test -s /etc/ssl/certs/ca-certificates.crt; \
      cat /etc/ssl/certs/ca-certificates.crt /run/secrets/build_ca > /run/bundle/ca.pem; \
      export SSL_CERT_FILE=/run/bundle/ca.pem; \
    fi; \
    apk upgrade --no-cache libcrypto3 libssl3 zlib
WORKDIR /app
COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --from=build --chown=root:root /app/THIRD-PARTY-NOTICES.txt ./THIRD-PARTY-NOTICES.txt
COPY --from=build --chown=root:root /app/sbom.cdx.json ./sbom.cdx.json
COPY --chown=root:root LICENSE ./LICENSE
# Runtime assets next to the compiled modules that load them:
#   dist/src/engine.js requires ../vendor/*.cjs, the page loads dist/src/web/static.
COPY --chown=root:root vendor ./dist/vendor
COPY --chown=root:root src/web/static ./dist/src/web/static
# The database migrations (src/db/migrate.ts reads dist/migrations, one fixed place two folders up from dist/src/db). Read
# only when a database is configured; a later step runs them.
COPY --chown=root:root migrations ./dist/migrations
# `bsx` on the PATH for `docker compose run --rm backscatter-api bsx ...`
RUN printf '#!/bin/sh\nexec node /app/dist/src/cli.js "$@"\n' > /usr/local/bin/bsx && chmod 0755 /usr/local/bin/bsx
# The runtime never calls npm, so drop it with its bundled (CVE-prone) node_modules, plus corepack and yarn.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn* \
 && addgroup -g 10001 -S bsapi && adduser -u 10001 -S -G bsapi -H -s /sbin/nologin bsapi
# Code and assets are root-owned and read-only to the service user (bsapi, uid/gid 10001; numeric so
# Kubernetes can check runAsNonRoot, above 10000 to stay clear of host UIDs).
USER 10001:10001
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "dist/src/http/main.js"]
