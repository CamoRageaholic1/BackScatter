# Running it locally in Docker

One image serves the API, the web page and MCP (`/mcp`), and carries the CLI as `bsx`. Compose runs it
hardened (read-only root filesystem, no capabilities, non-root user, published on 127.0.0.1 only).

## First run

```sh
cd backscatter-api
cp .env.example .env            # optional settings (VETRO, Drive, AI); nothing is required to start
mkdir -p secrets config routes  # secrets: token and key files (gitignored); config: override files; routes: your own routes
docker compose up -d --build
open http://127.0.0.1:8080      # no key: Compose runs AUTH_MODE=local, which answers this computer only
```

`AUTH_MODE=local` needs no key because it only serves this computer: the page must be opened as
`127.0.0.1` or `localhost`, the connection must come from this machine (the port is published on
`127.0.0.1` only), and pages on other sites cannot post to it. To require a key instead, set
`AUTH_MODE=apikey` and `API_KEYS=...` in `.env`. Online, behind Entra ID or Google sign-in, use
`AUTH_MODE=proxy`: see [auth.md](auth.md).

`docker compose ps` should show the service healthy. Logs: `docker compose logs -f`. Stop: `docker compose down`.

## The CLI in the container

```sh
docker compose run --rm backscatter-api bsx routes
docker compose run --rm backscatter-api bsx vetro status
docker compose run --rm backscatter-api bsx drive ls
```

Local `.sor` files: mount a folder for the run, e.g.
`docker compose run --rm -v "$PWD/shots:/shots:ro" backscatter-api bsx locate /shots/F12.sor`.

## VETRO

Put the token in `secrets/vetro-token` (a file with just the token), then in `.env`:

```sh
VETRO_TOKEN_FILE=/run/secrets/vetro-token
VETRO_TOKEN_CLASS=personal
# VETRO_ROUTE_OVERRIDES=/config/vetro-overrides.json   (a file in ./config)
```

`docker compose up -d` to apply, then `docker compose run --rm backscatter-api bsx vetro layers`.
Everything else: [vetro-adapter.md](vetro-adapter.md).

## Google Drive

Service account: put the key in `secrets/gdrive-sa.json` and set `GDRIVE_SERVICE_ACCOUNT_FILE=/run/secrets/gdrive-sa.json`
and `GDRIVE_FOLDER_IDS=...` in `.env`.

Your own login: put the Desktop OAuth client in `secrets/gdrive-client.json`, set
`GDRIVE_OAUTH_CLIENT_FILE=/run/secrets/gdrive-client.json`, `GDRIVE_TOKEN_FILE=/run/secrets/gdrive-token.json`
and `GDRIVE_FOLDER_IDS=...`, then sign in once:

```sh
docker compose run --rm --service-ports drive-login
```

It prints a Google link; open it on this machine. Google sends the browser back to `http://127.0.0.1:8765`,
which is published to the login container only for this run, and the refresh token is written to
`secrets/gdrive-token.json`. Then `docker compose up -d`: the Google Drive section in the File card, which
until then says what is missing, turns into the folder browser.
Everything else: [google-drive.md](google-drive.md).

## Behind a TLS-inspecting proxy

If `npm ci` fails during the build with a certificate error, pass the proxy's CA as a build secret (used
for that step only, never stored in the image):

```sh
docker build --secret id=build_ca,src=/path/to/corp-ca.pem -t backscatter-api:local .
```

## Notes

- The container runs with `ENVIRONMENT=production`: API keys are required and test-only settings are refused.
- `secrets/`, `config/`, `routes/` and `.env` stay on your machine; `.dockerignore` keeps them out of the image
  and `.gitignore` keeps `secrets/` and `.env` out of git.
- The image has no real plant data: the eight Backscatter training routes and one example route are fictional.
