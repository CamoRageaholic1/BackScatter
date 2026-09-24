# backscatter-api: multi-stage build, non-root, runs with a read-only root filesystem.
#   docker build -t backscatter-api .
#   docker run --rm -p 127.0.0.1:8080:8080 --read-only --tmpfs /tmp -e API_KEYS=... backscatter-api
# The CLI is in the image as `bsx`:  docker run --rm ... backscatter-api bsx routes
# Local use with secrets, Drive login and VETRO: see docker-compose.yml and docs/docker.md.
# Behind a TLS-inspecting proxy, pass its CA as a build secret (used for npm ci only, never stored in a layer):
#   docker build --secret id=build_ca,src=/path/to/corp-ca.pem -t backscatter-api .

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=build_ca \
    if [ -s /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY vendor ./vendor
RUN npx tsc -p tsconfig.json \
 && npm prune --omit=dev --no-audit --no-fund

FROM node:22-alpine AS runtime
LABEL org.opencontainers.image.title="backscatter-api" \
      org.opencontainers.image.description="OTDR .sor in, pole and span out. Deterministic locator with an optional Bedrock Mantle agent."
ENV NODE_ENV=production \
    ENVIRONMENT=production \
    HOST=0.0.0.0 \
    PORT=8080
WORKDIR /app
COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
# Runtime assets next to the compiled modules that load them:
#   dist/src/engine.js requires ../vendor/*.cjs, the page loads dist/src/web/static,
#   the file provider serves examples/routes from the package root when ROUTES_DIR is unset.
COPY --chown=root:root vendor ./dist/vendor
COPY --chown=root:root src/web/static ./dist/src/web/static
COPY --chown=root:root examples ./examples
# `bsx` on the PATH for `docker compose run --rm backscatter-api bsx ...`
RUN printf '#!/bin/sh\nexec node /app/dist/src/cli.js "$@"\n' > /usr/local/bin/bsx && chmod 0755 /usr/local/bin/bsx
# Code and assets are root-owned and read-only to the service user (node, uid/gid 1000; numeric so
# Kubernetes can check runAsNonRoot).
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "dist/src/http/main.js"]
