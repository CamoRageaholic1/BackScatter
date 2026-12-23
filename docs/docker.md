# Running it locally in Docker

One image serves the API, the web page and MCP (`/mcp`), and carries the CLI as `bsx`. The image is hardened: it
runs as a non-root user (`bsapi`, uid 10001), has no `npm`, `npx` or `yarn` in it, and works with a read-only root
filesystem. Compose adds no capabilities and publishes the port on 127.0.0.1 only.

## First run

```sh
cd backscatter                  # the folder git clone made
cp .env.example .env            # optional settings (units, limits, AI); nothing is required to start
mkdir -p secrets                # key files (gitignored), mounted read-only at /run/secrets
docker compose up -d --build --wait
```

Then open <http://127.0.0.1:8080> in a browser. It asks for no key: Compose runs `AUTH_MODE=local`, which answers this computer only.

`AUTH_MODE=local` needs no key because it only serves this computer: the page must be opened as
`127.0.0.1` or `localhost`, the connection must come from this machine (the port is published on
`127.0.0.1` only), and pages on other sites cannot post to it. To require a key instead, set
`AUTH_MODE=apikey` and `API_KEYS=...` in `.env`. Online, behind Entra ID or Google sign-in, use
`AUTH_MODE=proxy`: see [auth.md](auth.md).

**Keep the port on `127.0.0.1`.** In `local` mode the check on the connection is only "a private or loopback address", because a container cannot see who really connected: Docker Desktop forwards every connection from a private address, and on Linux a device on your network that reaches a port published on all interfaces keeps its own `192.168.x.x` address, then sends `Host: localhost` and is let in with no key. What keeps other machines out is the `127.0.0.1:` in `ports: ["127.0.0.1:8080:8080"]`. Do not remove it, and do not start the image with `docker run -p 8080:8080` in `local` mode; to serve other machines use `AUTH_MODE=apikey` (with `API_KEYS`) or `proxy`. The service prints an info line, `AUTH_MODE=local is bound to HOST=0.0.0.0 and accepts any peer on a private network address. Check how the container's port is published ...`, at startup in a container; it is the same with Compose and with `docker run -p`, so it cannot tell you which you have: check the `ports:` line. Details and what we could not test: [auth.md](auth.md#on-your-computer-auth_modelocal).

`docker compose ps` should show the service healthy. Logs: `docker compose logs -f`. Stop: `docker compose down`.

**Stopping.** On `SIGTERM` the service stops taking requests, lets running ones finish and ends what is left at `SHUTDOWN_DEADLINE_MS` (200 s by default, [operations.md](operations.md#stopping)). `docker stop` waits only 10 s before it kills the container, which would cut a running ask with no answer and no audit record. The Compose file sets `stop_grace_period: 240s` (the deadline plus 40 s). With plain Docker use `docker stop -t 240 <container>` (or `docker run --stop-timeout 240`). If you raise `AGENT_DEADLINE_MS`, `REVIEW_DEADLINE_MS` or `ANALYZE_*`, use the new deadline plus 40 s in both. With nothing running, it stops in well under a second.

## Keep traces on disk

Traces are held in memory and are gone after a restart. To keep them over restarts and upgrades (each one still goes when `TRACE_TTL_MIN` is up), give the service a volume. Put it in a file of your own, `docker-compose.override.yml`, which Compose reads by itself. Do not change `docker-compose.yml`: git would then refuse the next version. **If you already have a `docker-compose.override.yml`, add the lines to it by hand:** the first command below replaces the file.

```sh
cat > docker-compose.override.yml <<'END'
services:
  backscatter-api:
    volumes: ["traces:/data/traces"]
volumes:
  traces: {}
END
echo 'PERSIST_DIR=/data/traces' >> .env
docker compose build
docker compose run --rm --no-deps --user 0 --cap-add CHOWN --cap-add DAC_OVERRIDE --entrypoint chown backscatter-api -R 10001:10001 /data/traces
docker compose up -d --wait
```

The `chown` line is needed once: a new volume belongs to root, and the service runs as user 10001. Without it the service does not start and says who must own the folder. The same line repairs a volume that an image before 2.3.1 wrote. Other files and folders in there do not stop the start; a folder that the service cannot use and does not know as its own gets a warning in the log.

## The CLI in the container

```sh
docker compose run --rm backscatter-api bsx help
```

Local `.sor` files: mount a folder for the run, e.g.
`docker compose run --rm -v "$PWD/shots:/shots:ro" backscatter-api bsx ask /shots/F12.sor "customers down" --expected 8000 --units ft`.
The other commands are `bsx analyze`, `bsx plot` and `bsx review` ([README](../README.md)).

## AI keys

Put a key in a file under `./secrets` and point at it from `.env`, for example `ANTHROPIC_API_KEY_FILE=/run/secrets/anthropic-key`
(or `BEDROCK_API_KEY_FILE`, `API_KEYS_FILE`). The container runs as uid 10001, so the file must be readable by it
(for example `chmod 644`). To turn on the AI second opinion as well, set `AI_PROVIDER=anthropic` and `REVIEW_ENABLED=true`
([models.md](models.md#ai-second-opinion)).

## Behind a TLS-inspecting proxy

If `npm ci` fails during the build with a certificate error, pass the proxy's CA as a build secret (used
for `npm ci` and for the `apk upgrade` step in the runtime stage, never stored in a layer):

```sh
docker build --secret id=build_ca,src=/path/to/corp-ca.pem -t backscatter-api:local .
```

## Notes

- The container runs with `ENVIRONMENT=production`: API keys are required in `apikey` mode (`local` and `lan` take none; `proxy` takes them optionally) and test-only settings are refused. The AI client reaches only `api.anthropic.com` or Bedrock Mantle, or a host you name in `AI_ALLOWED_HOSTS`.
- `secrets/` and `.env` stay on your machine; `.dockerignore` keeps them out of the image and `.gitignore` keeps
  them out of git.
- The image carries no customer data. Traces live in memory and are dropped after `TRACE_TTL_MIN` unless you set `PERSIST_DIR` to a volume ([above](#keep-traces-on-disk)).
- The image carries `/app/LICENSE` and `/app/THIRD-PARTY-NOTICES.txt`, written during the build from the packages it ships.
- The image carries `/app/sbom.cdx.json`, a CycloneDX software bill of materials of the npm packages it ships (the runtime packages only, listed from the pruned `node_modules`). Read it with `docker run --rm --entrypoint cat backscatter-api /app/sbom.cdx.json`. `npm run sbom` makes the same list from the lockfile without a Docker build, and `node scripts/check-sbom.mjs sbom.cdx.json node_modules` checks an SBOM against an installed `node_modules` (every package present, nothing extra). It does not list the Alpine and Node layers, the vendored engine or the fonts. Those come from the base image, which the Dockerfile pins by digest (`node:26-alpine@sha256:...`), except for three busybox packages that float (see [The base image and its licenses](#the-base-image-and-its-licenses)). To move the pin, look the tag up again and change both `FROM` lines (the Dockerfile header has the command). What the OS layer really carries is read from the built image: `docker run --rm --entrypoint apk backscatter-api info -v`.

## CI image job

The `docker` job of `.github/workflows/ci.yml` runs on every pull request and push to `master`, on a GitHub-hosted runner (which has Docker and buildx). It checks that both `FROM` lines pin `node:26-alpine` by digest, builds this Dockerfile, prints the image's OS packages (`apk info -v`) and the OpenSSL and zlib inside Node in the log, checks the image's SBOM against its `node_modules`, runs `bsx help` and starts the service to check `/healthz` and the key gate, then scans the repository and the image with Trivy (`scripts/scan.sh` at the per-change thresholds). Nothing is pushed.

## The base image and its licenses

The image is built on the official `node:26-alpine` image, pinned by digest in the [Dockerfile](../Dockerfile). A Docker image hands over everything in it, so the image carries more than this repository's code and the npm packages.

The build upgrades three Alpine packages that the pinned base still ships with a published fix outstanding: `busybox`, `busybox-binsh` and `ssl_client` 1.38.0-r9, which have CVE-2026-124747 (HIGH, a heap overflow in wget's FTP resume, fixed in 1.38.0-r12). The newest `node:26-alpine` on 2026-12-22 carried r9 too. The service never uses wget over FTP; the packages are upgraded so the image carries no package with a known HIGH fix outstanding. That step needs the Alpine package mirror (`cdn.alpinelinux.org`) at build time and reads the same `build_ca` build secret as `npm ci`: the secret is joined to the system certificate bundle in a temporary file system and apk is pointed at that file, so the proxy's CA is added to the public roots, not put in their place, and neither the secret nor the joined file reaches a layer. That path has not been tried behind a TLS-inspecting proxy. The step goes away when a newer base digest carries the fix.

**Those three packages float.** They take whatever is newest on the base's Alpine branch (3.25) when the image is built (1.38.0-r13 on 2026-12-22), so the digest does not fix the whole image: two builds from the same commit and digest can carry different versions of them. Their versions are not pinned on purpose. Alpine's branch repositories keep only the current version of each package, so a pin would break the build the day Alpine replaces that version and would hold back the next fix. Everything else in the OS layer is what the digest says. Read what an image carries from the image: `docker run --rm --entrypoint apk <image> info -v`. The release checklist saves that listing, and the CI `docker` job prints it.

**What Trivy does not see.** Trivy reads the OS package database and the npm packages. The OpenSSL and zlib compiled into the Node binary (OpenSSL 3.5.10 and zlib 1.4 in Node 26.15.0 on 2026-12-15; `node -p "process.versions"` in the image shows them) are not in that database, so a scan neither finds nor clears them. They follow Node's own security releases, which reach this image when the base digest moves.

**Which scan gates what.** `npm run scan` fails on HIGH and CRITICAL vulnerabilities in the repository, and on any secret or misconfiguration at any severity; given an image (`npm run scan -- <image>`) it also fails on HIGH and CRITICAL vulnerabilities in the image and on any secret in it. The CI workflow's `docker` job runs it with the image on every change. `npm run scan -- --release <image>` (the release checklist) also fails on every vulnerability in the image that has a fix published, at any severity. A medium OS finding in the base image therefore does not turn a per-change run red on an unrelated commit, but it blocks a release.

- **Covered:** the npm packages the service runs on and the IBM Plex fonts. `/app/THIRD-PARTY-NOTICES.txt` carries their license texts, and `/app/sbom.cdx.json` lists the packages. `npm run check:licenses` checks that every runtime package and font has its license text, that none is AGPL, SSPL or a GPL variant, and that every license is on a short allowlist (anything else needs a person to decide). The CI workflow runs it on the runtime-only install, and the Dockerfile's build stage runs it on the pruned tree and the notices that build writes, so an image that fails it is not built.
- **Not covered:** the base image's own layers. The bill of materials and the notices do not list or reproduce the Alpine Linux packages (the C library, BusyBox and the rest of the Alpine base) or the Node.js runtime and the libraries built into it. Each has its own licenses, some of them copyleft.
- **Where those projects publish their sources:** the Alpine Linux project publishes the build files for its packages, and the Node.js project publishes the Node.js source code, each on its own public project site. The official image's own build files are public too. Find them through the project sites, and use the digest in the Dockerfile, with the package listing from `apk info -v` for the three that float, to know what to look up. This repository does not copy them.

This note says what is and is not covered. It does not claim to satisfy any license. What a customer must be given when an image is handed over is a question for a lawyer ([vendor-checklist.md](vendor-checklist.md)).
