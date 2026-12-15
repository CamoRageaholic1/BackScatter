# backscatter-api: multi-stage build, non-root, runs with a read-only root filesystem.
#   docker build -t backscatter-api .
#   docker run --rm -p 127.0.0.1:8080:8080 --read-only --tmpfs /tmp -e API_KEYS=... backscatter-api
# The CLI is in the image as `bsx`:  docker run --rm ... backscatter-api bsx help
# Local use with secrets: see docker-compose.yml and docs/docker.md.
# Behind a TLS-inspecting proxy, pass its CA as a build secret (used for npm ci only, never stored in a layer):
#   docker build --secret id=build_ca,src=/path/to/corp-ca.pem -t backscatter-api .

# Base image pinned by digest (the multi-arch index of node:26-alpine, read from the Docker Hub registry on 2026-12-15).
# The tag stays for people; the digest is what the build uses, and it fixes the whole OS layer: the build installs and upgrades
# no Alpine package. To move it, look the tag up again and change both stages:
#   curl -fsSI -H "Authorization: Bearer $(curl -fsS 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull' | jq -r .token)" \
#     -H 'Accept: application/vnd.oci.image.index.v1+json' https://registry-1.docker.io/v2/library/node/manifests/26-alpine | grep -i docker-content-digest
# (or `docker buildx imagetools inspect node:26-alpine`).
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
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
# into the image; the runtime never reads devDependencies. scripts/check-sbom.mjs (the CI workflow runs it) compares the SBOM with
# /app/node_modules. It covers the npm packages only: the Alpine and Node layers come from the base digest above, and
# `apk info -v` on the built image lists what the OS layer carries.
RUN npx tsc -p tsconfig.json \
 && npm prune --omit=dev --no-audit --no-fund \
 && node -e 'const f=require("fs");const p=JSON.parse(f.readFileSync("package.json","utf8"));delete p.devDependencies;f.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")' \
 && npm sbom --sbom-format=cyclonedx --sbom-type=application > /app/sbom.cdx.json \
 && node dist/scripts/third-party-notices.js --out /app/THIRD-PARTY-NOTICES.txt \
 && node scripts/check-licenses.mjs --root /app --notices /app/THIRD-PARTY-NOTICES.txt

FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS runtime
LABEL org.opencontainers.image.title="backscatter-api" \
      org.opencontainers.image.description="OTDR .sor in, the fault along the fiber out. Deterministic trace analysis with an optional AI agent (Bedrock Mantle or the Anthropic API)."
ENV NODE_ENV=production \
    ENVIRONMENT=production \
    HOST=0.0.0.0 \
    PORT=8080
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
