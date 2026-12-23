# Configuration reference

BackScatteR is configured only by environment variables. They are read once at startup and checked against one schema (`src/config.ts`). If anything is wrong the service does not start: it prints every problem, with the variable name, to standard error and exits with status 2. Nothing is changed while it runs; to change a setting, restart.

Every setting is optional except what the mode you choose needs: a key, a gate's identifiers, or `LAN_HOSTS`. [.env.example](../.env.example) lists them with placeholders. Unsafe combinations are refused in production, and the last column below says which.

## How values are read

- **Empty is unset.** `FOO=` is the same as not setting `FOO`.
- **Booleans** are `1`, `true`, `yes`, `on` or `0`, `false`, `no`, `off` (any case). Anything else is an error.
- **Integers** are whole numbers inside the range shown. `20MB` or `1e3` is an error.
- **Lists** are comma separated; spaces around entries are trimmed.
- **Names that are not in the schema are ignored without a warning.** A misspelled variable (`TRACE_TTL_MINS`) silently leaves the default in place. Check the name against this page, and check what the service actually runs with at `GET /v1/status` (`config`, with secrets left out).
- **`.env` file.** The service entry points load `.env` from the working directory first; a variable already in the environment wins. Docker Compose reads `.env` through `env_file`.
- **Secrets from files.** `API_KEYS`, `BEDROCK_API_KEY` and `ANTHROPIC_API_KEY` each have a `_FILE` twin that names a mounted file. The plain variable wins when both are set (the file is then not opened). An unreadable or empty file stops startup with a message that names the setting, never the path or the contents.
- **`ENVIRONMENT=production`** is what "production" means below. The Docker image, the Compose file and the EKS Deployment set it. It also adds the `Strict-Transport-Security` header to responses. If `ENVIRONMENT` is not set and `HOST` is not a loopback address, the service refuses to start (see the `ENVIRONMENT` row).
- **At startup** the service logs the host the AI model client talks to (when `AI_PROVIDER` is not `off`) and, once each, every protection this configuration switches off, as lines that start with `PROTECTION OFF:` (sign-in disabled, the Host check skipped, `lan` mode, an ALB pin left unset, a test switch, `ENVIRONMENT=development` on a reachable address). `local` mode on a reachable address, which every container is, gets one info line instead: check how the port is published.

## Service

| Setting | Default | Allowed | What it does | Production |
|---|---|---|---|---|
| `PORT` | `8080` | 1 to 65535 | TCP port to listen on. | No |
| `HOST` | `127.0.0.1` | an address or host name | Address to bind. The image sets `0.0.0.0`. With `AUTH_MODE=disabled`, a `HOST` that is not loopback is refused unless `ALLOW_INSECURE=true`. With any other mode, a `HOST` that is not loopback needs `ENVIRONMENT` to be set. | No |
| `ENVIRONMENT` | unset, which means `development` on a loopback `HOST` only | `development`, `production` | Switches on the production refusals in this table and the HSTS header. **Unset with a `HOST` that is not loopback is refused at startup**: say `production` on a server, or `development` to run without these protections on purpose (the service then logs a `PROTECTION OFF` warning). | The switch itself |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` (lower case) | Level of the JSON service log on standard output. It does not affect the audit log, which is written whatever the level is (to `AUDIT_LOG`, or to standard output as lines marked `"log":"audit"`). | No |
| `TRUST_PROXY` | `false` | `true`, `false`, a hop count 1 to 32, or a comma separated list of proxy addresses or ranges (`10.0.0.0/8`) | Trust `X-Forwarded-For` and `X-Forwarded-Host` from a reverse proxy, so rate limits see the client's address. A hop count is the number of proxies in front (`1` behind one load balancer) and reads the entry the nearest proxy added; a list is the stricter form and reads the header only from a peer inside it; `true` trusts every hop, so the client chooses its own address (a warning at startup in production). Set it only behind a proxy you run. **Upgrade note:** `TRUST_PROXY=1` used to mean `true`; it now means one proxy hop. Refused with `AUTH_MODE=local` and `lan` (any value but `false`), in any environment. See [auth.md](auth.md). | Refused with `local` and `lan`; `true` logs a warning |
| `LEGAL_NAME` | `CamoZeroDay` | 1 to 80 letters, digits, spaces and `. , & ' ( ) -` | Who offers this copy of BackScatteR: the party the terms of use name, including in the limit of liability. Set it to your company's name when you run BackScatteR for others. Changing it changes the terms version, so everyone is asked to agree again. | No |
| `CONTACT_EMAIL` | `security@osisekfamily.com` | one email address | Where people write about the terms, their data or a security problem: the Legal dialog's links and the `Contact` line of `/.well-known/security.txt`. Changing it changes the terms version. | No |
| `PUBLIC_URL` | none | an origin: `https://host[:port]`, no path, query or user; `http://` only for a loopback host | The address people open. Adds the `Canonical` line to `/.well-known/security.txt`. | No |
| `CORS_ORIGINS` | none | exact origins, no wildcard, no path. With `local`: localhost only. With `lan`: localhost or `LAN_HOSTS` only | Browser origins allowed to call the API from another site. Off unless listed. | `http://` origins are refused unless the host is loopback |
| `ALLOW_INSECURE` | `false` | boolean | The override for two refusals: `AUTH_MODE=disabled` in production, and `AUTH_MODE=disabled` on a non-loopback `HOST`. It also skips the Host-name check in `disabled` mode. It does nothing else: it no longer unlocks `AGENT_ALLOW_NON_AWS` or any model endpoint, so no one switch both turns sign-in off and loosens the AI endpoint. The service logs `PROTECTION OFF` lines for it at startup. For an isolated test deployment only. | Accepted: it is the override. Never set it in real service |

## Signing in and keys

Read [auth.md](auth.md) first: it explains the five modes and what each gate checks.

| Setting | Default | Allowed | What it does | Production |
|---|---|---|---|---|
| `AUTH_MODE` | `apikey` | `apikey`, `proxy`, `local`, `lan`, `disabled` | How callers are identified. `apikey`: a key in `API_KEYS`. `proxy`: a signed token from your sign-in gate, plus optional keys. `local`: no key, this computer only (the Compose default). `lan`: no key, private-network peers only, at the `LAN_HOSTS` names. `disabled`: no key, loopback only, for `npm run dev`. | `disabled` is refused unless `ALLOW_INSECURE=true` |
| `API_KEYS` | none | comma or line separated; each entry `key` or `key:scope+scope` | Accepted API keys. A key is 16 or more characters, has no whitespace, does not start with `#` and does not start with `eyJ` (that looks like a token). No duplicates. Scopes are `read`, `locate`, `ask`; no suffix means all three. `admin` (everything under `/v1/admin`) is never part of that default: a key has it only when its suffix names it (`key:read+locate+ask+admin`). Lines starting with `#` are comments. Required with `apikey`; optional with `proxy`; ignored with the other modes. | No |
| `API_KEYS_FILE` | none | a file path | The same list, read from a mounted file. Used only when `API_KEYS` is empty. | No |
| `LAN_HOSTS` | none | comma separated host names or IPv4 addresses, no scheme, port, path or wildcard | `AUTH_MODE=lan` only, and required there: the addresses people open (for example `192.0.2.10,backscatter.lan`). Any other `Host` gets `421 host_not_allowed`. | No |

### Sign-in gate (`AUTH_MODE=proxy` only)

These are read only with `AUTH_MODE=proxy`. Elsewhere they are ignored; the three role settings (`AUTH_ADMINS`, `AUTH_ADMIN_ROLE`, `AUTH_DEFAULT_ROLE`) are also named in a startup warning there.

| Setting | Default | Allowed | What it does | Production |
|---|---|---|---|---|
| `AUTH_PROXY` | none (required) | `alb`, `cloudflare`, `iap`, `oidc` | Which gate sits in front: an AWS load balancer, Cloudflare Access, Google IAP, or an Entra ID or Google ID token passed by oauth2-proxy or a platform. | No |
| `AUTH_PROXY_HEADER` | per gate: `x-amzn-oidc-data`, `cf-access-jwt-assertion`, `x-goog-iap-jwt-assertion`, `authorization` | comma separated header names | Where to read the signed token. Unsigned identity headers (`X-Forwarded-Email`, `X-Forwarded-User`, `x-goog-authenticated-user-*`, `x-amzn-oidc-identity`, `x-ms-client-principal*` and similar), `cookie` and `x-api-key` are refused as a source. | No |
| `AUTH_ALLOWED_DOMAINS` | none | domain names such as `example.com` | A second check after the gate: allow an account whose email domain (or Google `hd` claim) is listed. Required with Google. | No |
| `AUTH_ALLOWED_EMAILS` | none | email addresses | The same check by address. An account is allowed if its address or its domain is listed. | No |
| `AUTH_USER_SCOPES` | `read+locate+ask` | scopes joined by `+` | Scopes given to signed-in people (members). API keys keep their own. `read+locate` takes the AI away from signed-in users. `admin` is refused here: it would go to everyone signed in. | No |
| `AUTH_ADMINS` | none | comma separated `<issuer>\|<subject>` or `google:<email>` | The people who are admins: the member scopes plus `admin`. A person is named by the signed token's issuer and subject (for an Entra ID token, `oid`; behind an ALB, the pairwise `sub`), as [auth.md](auth.md#roles) lists them per gate; `google:<email>` counts only for a Google account in a verified Workspace domain. An Entra email is refused, and so is an entry this gate can never match (another tenant, an issuer it does not sign in with, `google:` without Google). Ignored outside `proxy`, with a startup warning. | No |
| `AUTH_ADMIN_ROLE` | none | an Entra app role value, such as `BackScatteR.Admin` | `oidc` with Entra ID only: a person whose token carries this app role (exactly, case included) is an admin. Refused with another gate; ignored outside `proxy`, with a startup warning. | No |
| `AUTH_DEFAULT_ROLE` | `member` | `member`, `viewer` | The role of everyone signed in who is not an admin. `viewer` has the `read` scope only (it can still grade and set a trace's expected length; [auth.md](auth.md#roles)). `admin` is refused. Ignored outside `proxy`, with a startup warning. | No |
| `AUTH_ALB_ARN` | none | an ALB ARN `arn:aws:...:loadbalancer/app/<name>/<id>` | `alb` only, required: the token must be signed by this load balancer. The China partition is refused. | No |
| `AUTH_ALB_ISSUER` | none | comma separated https issuer URLs | `alb` only: accept only these identity providers. Entra `common`, `organizations` and `consumers` are refused. Including Google requires `AUTH_ALLOWED_DOMAINS` or `AUTH_ALLOWED_EMAILS`. | Required with `alb` |
| `AUTH_ALB_CLIENT_ID` | none | comma separated OIDC client IDs | `alb` only: the client ID of the listener rule's OIDC settings (EKS: the `clientID` in `oidc.env`, which `deploy.sh` copies here). The signed token's `client` value must be one of them. | Required with `alb` |
| `AUTH_CF_TEAM` | none | a Zero Trust team name or `<team>.cloudflareaccess.com` | `cloudflare` only, required. | No |
| `AUTH_CF_AUD` | none | the Access application's AUD tag, 16 to 128 letters and digits | `cloudflare` only, required. | No |
| `AUTH_IAP_AUDIENCE` | none | `/projects/<number>/global/backendServices/<id>`, `/projects/<number>/apps/<id>` or `/projects/<number>/locations/<region>/services/<name>` | `iap` only, required. | No |
| `AUTH_ENTRA_TENANT_ID` | none | a GUID | `oidc`: your Entra tenant. Needs `AUTH_ENTRA_CLIENT_ID`. | No |
| `AUTH_ENTRA_CLIENT_ID` | none | a GUID | `oidc`: the app registration's Application (client) ID. | No |
| `AUTH_GOOGLE_CLIENT_ID` | none | `<number>-<id>.apps.googleusercontent.com` | `oidc`: Google sign-in. Needs `AUTH_ALLOWED_DOMAINS`. With `oidc`, set the Entra pair, this, or both. | No |
| `AUTH_ALLOW_TEST_ENDPOINTS` | `false` | boolean | **Test only.** Permits `AUTH_KEYS_URL`. By itself it changes nothing. | Refused in every `AUTH_MODE`, even with `ALLOW_INSECURE=true` |
| `AUTH_KEYS_URL` | none | `https://` URL, or `http://` on a loopback address | **Test only.** Replaces every vendor key address the gate would fetch signing keys from with this one URL, for a test double. Needs `AUTH_ALLOW_TEST_ENDPOINTS=true`. Never point it at a server you do not fully control: whoever serves the keys can sign in as anyone. | Refused in every `AUTH_MODE`, even with `ALLOW_INSECURE=true` |

`AUTH_ALLOW_TEST_ENDPOINTS` and `AUTH_KEYS_URL` exist for the test suite. They are not in `.env.example` and have no use in a real deployment. Both are refused in production whatever `AUTH_MODE` is (before, only `AUTH_KEYS_URL` was, and only with `proxy`).

How many signing-key lookups an unsigned request can cause behind an ALB is fixed in code, not a setting: only a token with the pinned signer, issuer and client can cause one, at most 2 key fetches per minute from one address and 8 in total, at most 32 cached keys and 32 remembered unknown key ids. A key already held is always served. A key ID the key server answers 404 for is a failed sign-in (`401`, counted by the failed sign-in throttle); a spent budget or an unavailable key server is `503` with `Retry-After`, not counted.

## Uploads, traces and storage

| Setting | Default | Allowed | What it does | Production |
|---|---|---|---|---|
| `MAX_UPLOAD_MB` | `20` | 1 to 200 | Largest `.sor` file accepted, over REST and MCP. Larger gets `413 payload_too_large`. | No |
| `REQUEST_TIMEOUT_MS` | `300000` | 1000 to 3600000 | All of one request must arrive within this time (a 20 MB file needs about 0.6 Mbit/s at the default). Raise it with `MAX_UPLOAD_MB` on slow links. Node checks about every 30 s, so a small value is not honoured to the second. | No |
| `CONNECTION_TIMEOUT_MS` | `0`, which means derived: the longest request the service can run (an ask or a second opinion with its wait in the analysis queue, or a measurement with its wait in the measure queue; `AGENT_DEADLINE_MS`, `REVIEW_DEADLINE_MS` and `ANALYZE_*` set it) plus 30 s, at least 120 s (`210000` with the defaults) | 0, or at most 3600000 and not below the longest request plus 5 s | A connection that carries no traffic for this long is closed, even while a request is running on it (Fastify's own 72 s keep-alive limit already closes idle connections between requests). A value below the longest request plus 5 s (`185000` with the defaults) is refused at startup, because it would close the connection of a running ask or review. | No |
| `DEFAULT_UNITS` | `ft` | `ft`, `m` (any case) | Feet or meters in the words, CSV headers, reports and CLI output. A request can ask for the other with `units=ft\|m`. JSON numbers stay in meters. | No |
| `TRACE_TTL_MIN` | `60` | 1 to 10080 (7 days) | Minutes a trace is kept after upload. Uploading the same file again renews it. Refused with `DATABASE_URL`, where `TRACE_RETENTION_DAYS` applies. | No |
| `TRACE_MAX` | `200` | 1 to 100000 | Most traces in memory, all keys together. Beyond it, the owner holding the most traces gives up their own least recently used trace first (not the least recently used of all); a persisted copy stays on disk until it expires. Ignored with `DATABASE_URL` (a startup warning says so). | No |
| `TRACE_MAX_MB` | `512` | 16 to 65536 | Memory budget for stored traces: each file's bytes plus its sample array plus 4 KiB. It does not count the analysis objects, so real use is higher. With `DATABASE_URL` it is the budget of each instance's analysis cache: an analysis is kept at most an hour after it was stored there, read or not, or less when it is pushed out, and is then worked out again from the stored file. | No |
| `TRACE_MAX_PER_KEY` | `200` | 1 to 100000 | Most traces one key or one signed-in account keeps. Beyond it that owner's own oldest trace is dropped, from memory and disk. Refused with `DATABASE_URL`, where `TRACE_QUOTA_PER_PERSON` applies and nothing is dropped. | No |
| `PERSIST_DIR` | none (memory only) | a directory path | Keep each trace's `.sor` bytes and a small metadata file on disk, under `<dir>/<owner id>/`, files `0600` in directories `0700`, deleted when the trace expires. Created at startup if missing. The service writes there at startup, and stops with who must own the folder when it cannot ([docker.md](docker.md#keep-traces-on-disk)). | No |
| `DATABASE_URL` | none | a `postgres://` or `postgresql://` URL with no query parameters and no fragment (a unix socket as a percent-encoded path host, `postgres://user@%2Fvar%2Frun%2Fpostgresql/db`) | Keep people, keys and traces in PostgreSQL (15 or newer) and the trace files under `BLOB_DIR`. Every request's person or key is then recorded on its first request and checked on every request: one an administrator turned off (`status` `disabled` or `erased` in the `principals` table) gets `403 account_disabled` at once, whatever token it signs in with (an API key is a principal of its own, turned off by its own row: turning a person off does not turn off a key they know). Expired traces are deleted by a sweep every 10 minutes, run by one instance of the deployment at a time, for this deployment's organization only (another organization on the same database sweeps its own, with its own `BLOB_DIR`). The same sweep removes a file under `BLOB_DIR` that no trace uses and that is over an hour old (left when the removal right after a delete or a failed upload could not run), looking at up to 5,000 files a sweep and going on from there at the next. A database that cannot answer gives `503 store_unavailable`, never a fallback to memory. Only the HTTP service uses it: the CLI, MCP over stdio and the eval keep their traces in memory. A secret: never logged, and `/v1/status` says only `"database": "configured"` and the settings below. Refused together with `PERSIST_DIR`. Any `?...` is refused, not only `sslmode`: the driver lays every parameter in the URL (`statement_timeout`, `options=-c ...`, `host`, ...) over the `DB_*` settings, so one could undo them. | No |
| `DATABASE_URL_FILE` | none | a file path | A mounted file holding `DATABASE_URL` (read when the variable is not set). An unreadable or empty file is refused at startup; the message names the setting, never the path. | No |
| `DB_POOL_MAX` | `5` | 1 to 100 | Database connections per instance. | No |
| `DB_CONNECT_TIMEOUT_MS` | `5000` | 100 to 120000 | How long to wait for a database connection. | No |
| `DB_STATEMENT_TIMEOUT_MS` | `5000` | 100 to 600000 | The server stops a statement that runs longer; a transaction left idle twice as long (at least 10 s) is ended. Not for the migrations, which have their own limits (`DB_MIGRATE`). | No |
| `DB_SSL` | `verify-full`, or `off` when the host is a loopback address or a unix socket (whatever `ENVIRONMENT` says) | `verify-full`, `require`, `off` | TLS to the database. `verify-full` checks the server's certificate and name; `require` encrypts without checking; `off` does not encrypt. To a database off this machine, anything but `verify-full` is refused in production unless `DB_ALLOW_INSECURE_TLS=true`, and logged as `PROTECTION OFF` at startup in every environment. | `verify-full` |
| `DB_ALLOW_INSECURE_TLS` | `false` | boolean | Production only: accept `DB_SSL=off` or `require` to a database off this machine (a private network you have decided to trust, such as a Compose network). When it lets weaker TLS through, startup prints a `PROTECTION OFF` line for it; set with `DB_SSL=verify-full`, or for a loopback or socket host, it changes nothing and prints nothing. | No |
| `DB_SSL_CA_FILE` | none (Node's own list) | a file path, PEM | The certificate authority the database's certificate is checked against (for RDS, the RDS certificate bundle: Node's own list does not hold the RDS authorities, so `verify-full` fails without it). | With RDS |
| `DB_MIGRATE` | `check` | `check`, `auto` | `check`: refuse to start while a migration is pending (run `bsx db migrate` first, once per release, as its own job). `auto`: apply the pending migrations at startup, under the migration lock (one instance, Compose). Either way the migrations run on a connection of their own with their own limits, fixed in code: a statement may run up to an hour (an index or a backfill on a full table), with no client-side timer, and a step waits at most 3 s for a lock on a table, then fails with SQLSTATE `55P03` instead of holding every request on that table behind it (run it again when the table is quieter). Run as a job, give it a deadline of its own (a Kubernetes Job's `activeDeadlineSeconds`, [eks.md](eks.md#a-database)): with no client-side timer, a connection that stops answering without closing would wait for ever. The 3 s is below the default `DB_STATEMENT_TIMEOUT_MS` (5 s), so a request that queued behind a waiting step goes on before its own limit would answer it `503`; with `DB_STATEMENT_TIMEOUT_MS` below 3 s such a request can still get `503` while a migration waits. | `check` |
| `BLOB_DIR` | none | a directory path | Required with `DATABASE_URL`: the folder the trace files are kept in, as `<dir>/<organization id>/<xx>/<sha256>` (`0600` files in `0700` folders), on a persistent volume. With the folder, run one instance. One `BLOB_DIR` goes with one database: back them up and restore them together, to the same point. A database restored to an earlier point, or a copy of it (a clone, a disaster-recovery drill) started on the same `BLOB_DIR`, has no row for the files uploaded since, and its retention sweep removes those files after an hour; the traces then read as absent if the newer database comes back. Give a copy its own copy of the folder. | Yes, with a database |
| `ORG_SLUG` | `default` | 1 to 40 of `a-z`, `0-9`, `-`, `_`, starting with a letter or digit | The organization this deployment's people, keys and traces belong to, created in the database when missing. Two deployments with different names on one database never see each other's traces. Changing it starts a new organization: everyone starts with no traces, and the old organization's traces stay in the database and its files under `BLOB_DIR/<old organization id>/`. No sweep deletes them any more (each deployment sweeps only its own organization), so they are kept past `TRACE_RETENTION_DAYS`. To keep them, set the old name back. To delete them, see **After an `ORG_SLUG` change** below this table. | No |
| `TRACE_RETENTION_DAYS` | `365` | 1 to 3650 | With `DATABASE_URL`: a trace is deleted this many days after its last upload (uploading the same file again restarts the clock). A change applies to the traces already stored, shorter or longer: the first retention sweep after the restart (30 s after start, then every 10 minutes) sets each stored trace's expiry to its last upload plus the new period, up to 100,000 traces a sweep, and deletes the ones already past it. Traces stored before migration 0003 have no recorded last upload: the first sweep takes it as their expiry minus the configured period, or their last use when that is earlier, and never before they were first stored. That is exact for a trace stored under the setting in force at that sweep; a trace stored under a shorter period than the current one gets the current period from when it was first stored. While instances with two settings run side by side (a rolling deploy), each sweep applies its own, so the period settles on the new one once the old instances are gone. | No |
| `TRACE_QUOTA_PER_PERSON` | `2000` | 1 to 10000 | With `DATABASE_URL`: the most traces one person or key keeps. An upload past it gets `409 quota_exceeded`; nothing is deleted to make room. The upper bound keeps every trace a person holds in `GET /v1/traces`, so the page can list and delete all of them. | No |
| `TRACE_BYTES_PER_PERSON` | `2147483648` (2 GiB) | `0`, or from `MAX_UPLOAD_MB` in bytes to 1099511627776 (1 TiB) | With `DATABASE_URL`: the most bytes of trace files one person or key keeps (the sum of the file sizes of the traces they hold). An upload past it gets `409 quota_exceeded`, writes no file, and nothing is deleted to make room. `0` turns the byte limit off: then only `TRACE_QUOTA_PER_PERSON` bounds a person, at 2000 x `MAX_UPLOAD_MB` (40 GB with the defaults). The worst case for `BLOB_DIR` is the number of people times this limit (a file several traces share is stored once). When the disk under `BLOB_DIR` is full anyway, an upload gets `507 storage_full`. | No |
| `PEOPLE_MAX` | `10000` | 1 to 10000000 | With `DATABASE_URL`: the most people the organization records. A new person past it gets `403 people_limit_reached` at sign-in; people already recorded and API keys are not affected. | No |
| `STATS_PER_PERSON` | `false` | boolean | With `DATABASE_URL`: usage statistics name who did each thing. Off (the default), the statistics are counts for the whole organization: no statistics row names a person or a key, and `GET /v1/admin/stats/usage?by=person` answers `409 per_person_stats_off`. On, each usage event and daily count also holds the id of the person or key's row in the database, so an administrator can see, per person or key and per day, how many uploads, questions, AI calls, second opinions, exports, grades and MCP tool calls they made and how many of their requests failed or were refused. Nothing else is added: never file text, file names, cable or fiber ids, locations, notes, trace ids, distances, addresses or keys ([data-handling.md](data-handling.md#usage-statistics)). Turning it on is monitoring of staff: some places require that people are told first. | No |
| `STATS_RAW_DAYS` | `90` | 1 to 3650 | With `DATABASE_URL`: the raw usage events (one row per request counted) are deleted this many days after they were written, by the retention sweep. | No |
| `STATS_DAILY_DAYS` | `730` | 1 to 3650 | With `DATABASE_URL`: the daily usage counts are deleted this many days after their day, by the retention sweep. Also the longest window one statistics query may ask for. | No |
| `ANALYZE_WORKERS` | `2` | 1 to 32 | Worker threads that parse and analyze files. Each worker's heap is capped at 512 MB (old generation) plus 64 MB (young); the caps are fixed in code. It also sets the number of measure worker threads (the cursor measurements; each capped at 64 MB plus 16 MB, with a sample cache of at most 32 MB), a pool of their own. | No |
| `ANALYZE_TIMEOUT_MS` | `10000` | 500 to 120000 | Hard limit per file. The worker is stopped and replaced, and the upload gets `422 analysis_timeout`. (Each measurement tool has its own limit, 7 s, fixed in code: `422 measure_timeout`.) | No |
| `ANALYZE_QUEUE` | `16` | 1 to 1000 | Files that may wait beyond the running ones. More gets `503 analyzer_busy`. The measure pool's queue holds three times as many tools, at least 8 (`503 measure_busy`). | No |
| `ANALYZE_PER_KEY` | `4` | 1 to 1000 | Files (and cable batches, and reloads of persisted traces) one key may have running or waiting. More gets `429 too_many_analyses` for that key only. Waiting files are served round-robin by key, and one key runs at most `ANALYZE_WORKERS - 1` at once (at least 1; every worker in the no-key modes), so another key's file never waits for all of them. In the measure pool a key may have five times as many tools in flight, at least 8, so a full 8-tool request always fits (`429 too_many_measurements`; no per-key cap in the no-key modes). | No |
| `AUDIT_LOG` | none (records go to standard output, marked `"log":"audit"`) | a file path | Append-only JSON-lines audit file, created `0600` with its folder `0700`, reopened on `SIGHUP` for rotation. A failed write never fails the request (see `AUDIT_REQUIRED`). See [operations.md](operations.md#the-audit-log). | No |
| `SHUTDOWN_DEADLINE_MS` | unset: the longest request plus 20 s (`200000` with the defaults) | 0 (the default) or 1000 to 600000 | After `SIGTERM` or `SIGINT`: how long running requests may finish before open asks and reviews are aborted (answered `503 shutting_down`), the worker pool is closed and the process exits. Follows `AGENT_DEADLINE_MS`, `REVIEW_DEADLINE_MS` and `ANALYZE_*` when unset; a smaller value is accepted and logged as a warning at startup. See [operations.md](operations.md#stopping). | No |
| `AUDIT_REQUIRED` | `false` | boolean | What to do when the `AUDIT_LOG` file cannot be written. `false`: keep serving, every record goes to standard output marked `audit_degraded`. `true`: after 30 s of failures refuse the requests that must be audited with `503 audit_unavailable` until the file takes a write. Needs `AUDIT_LOG`: `true` without it is refused at startup. The startup log says which is in force. | No |
| `MCP_FILE_ROOT` | none | a directory path, not `/` | The only folder the stdio MCP server's `analyze_trace` may read `.sor` files from. Never used over HTTP. Empty turns `file_path` off. | `/` is refused everywhere |

**Database roles.** Give the service a role that can read and write the tables and use the sequence, and nothing more: no `CREATE` on the schema, not the owner of the tables. Run the migrations (`bsx db migrate`, once per release, as its own job; `bsx db status` lists what is pending and exits 1 while something is) with a second role that owns the schema and can create in it. Then a mistake or a compromise in the running service cannot change or drop the schema, and only the migration job ever needs the stronger credential. For example, with a schema of its own (the names are yours to choose; set each role's password with `\password` in `psql`, or use IAM authentication, rather than writing it into a script):

```sql
-- As an administrator, once.
CREATE ROLE bsx_migrate LOGIN;  -- owns the schema; runs bsx db migrate
CREATE ROLE bsx_app LOGIN;      -- the service (DATABASE_URL)
CREATE SCHEMA bsx AUTHORIZATION bsx_migrate;
GRANT USAGE ON SCHEMA bsx TO bsx_app;
ALTER ROLE bsx_migrate SET search_path = bsx;
ALTER ROLE bsx_app SET search_path = bsx;

-- As bsx_migrate, before the first bsx db migrate: every table and sequence a migration
-- creates is then open to the service for reading and writing, and for nothing else.
ALTER DEFAULT PRIVILEGES IN SCHEMA bsx GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bsx_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA bsx GRANT USAGE, SELECT ON SEQUENCES TO bsx_app;
```

On a schema that already has the tables, grant them once as well (`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA bsx TO bsx_app;` and `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA bsx TO bsx_app;`). Checked on PostgreSQL 15: the migrations apply as `bsx_migrate`, and `bsx_app` can run the service's statements but gets `42501` for `CREATE TABLE`, `DROP TABLE` and `ALTER TABLE`.

**Connection poolers.** Each connection the service opens sets `statement_timeout`, `idle_in_transaction_session_timeout` and `application_name` as startup parameters, and each migration step sets `lock_timeout` inside its transaction. PgBouncer refuses startup parameters it does not know (`unsupported startup parameter`) unless they are listed in its `ignore_startup_parameters`, and then the timeouts are silently not applied; RDS Proxy may treat them the same way or pin the connection. The service has not been tested behind either: connect it to the database directly, or check that your pooler passes these settings through. Transaction pooling is otherwise compatible with what the service does (every lock it takes is held only within one transaction).

**After an `ORG_SLUG` change.** The old organization's traces and files are kept until you delete them; nothing sweeps them. To delete them, as the migration role (the database's own backups keep them until those expire):

```sql
SELECT id FROM orgs WHERE slug = 'old-name';   -- the old organization's id
BEGIN;
DELETE FROM traces WHERE org_id = '<that id>';
DELETE FROM blobs WHERE org_id = '<that id>';
COMMIT;
```

Then remove the folder `BLOB_DIR/<that id>/` on the volume. The organization's people and keys stay in `principals` (they are never deleted yet, as for every organization); the `orgs` row can stay too. Delete the rows before the files: a row whose file is gone reads as absent, while a file without a row is only unreachable. The old organization's usage statistics stay as well until you delete them (`DELETE FROM usage_events WHERE org_id = '<that id>';` and the same for `usage_daily`); the retention sweep prunes only the current organization's.

### Usage statistics from the command line

With a database, the service counts its own use ([data-handling.md](data-handling.md#usage-statistics)); an administrator reads the counts with `GET /v1/admin/stats/usage` and `/outcomes` ([api.md](api.md#administrators)). The no-key modes (`AUTH_MODE=local` and `lan`) have no administrator, so the same numbers come from the command line, with the same `DATABASE_URL` (and `ORG_SLUG`, if set) as the service:

```sh
bsx stats usage                                     # the last 30 days, per day, the organization's totals
bsx stats usage --from 2026-12-01 --to 2026-12-31 --group week
bsx stats usage --by person                         # needs STATS_PER_PERSON=true
bsx stats outcomes --by pulse                       # the answers per pulse width (default: per wavelength)
```

It prints JSON, the same `rows` as the routes. It only reads: it never migrates and never creates the organization (a database that has none says so). Whoever can run it already holds the database's connection string, which reaches more than the counts.

## Rate and ask limits

A token bucket per key (per signed-in account behind a gate, per client address with no key). Each request costs tokens: 1 by default; 2 for an upload, a comparison, the fiber PDF and the trace picture; 4 for the cable batch and cable reports; 5 for `/v1/ask`; 6 for the AI second opinion. A `POST /mcp` tool call costs what the HTTP route doing the same work costs (`analyze_trace` with a file, `compare_traces` and `trace_plot` 2, `cable_summary` 4, the others 1), and at least 2 when its body is over 1 MB or sent without `Content-Length`: 1 (or 2) is taken before the body is read, the rest once the body names the tool, before it runs. The bucket refills at `RATE_LIMIT_PER_MIN` tokens a minute up to `RATE_LIMIT_BURST`. An empty bucket gets `429 rate_limited` with `Retry-After`. A cursor measurement costs 1 token whatever its number of tools: the work it does is counted by the measurement work budget instead (`MEASURE_WORK` in `src/config.ts`, fixed in code: 40,000 M work units a minute per key, 120,000 M saved; not in the no-key modes). No request or tool count can follow that work: an 8-tool request built to spend every budget is about 11 s of a worker, an honest one on a real file a few milliseconds, and both are one request of 8 tools. With the budget, the page's readout (5 tools) costs a median 948 M and at most 1,035 M on the slowest vendor sample file (example5; 60 cursor pairs with A over 5 to 55 % of the fiber and B over 60 to 95 %, the trace's events as neighbours; at most 1,074 M with B at the end), and 3 to 23 M on the other files. A request is let in while the key has work left, whatever it may cost, and each tool pays what it counted as it ends, so the cheapest readout is never refused for what it might have cost. Completed readouts on that worst distribution: one every 1.5 s spends about what comes back (measured over 5 minutes: the bucket stayed at 119 to 120 G; at 1,074 M each it would last 40 minutes), and one every second drains about 10 G a minute (measured over 5 minutes: 120 G to 70 G, so about 12 minutes; at 1,074 M each, 4.9). The page sends nothing while a cursor is dragged (one readout 150 ms after release) and cancels a readout still on its way when it sends the next. One key flooding the heaviest requests (11,200 M each) gets its saved work and at most 20 tools of overdraft once (152,000 M, about 2.5 minutes of one worker; each tool is charged as it ends, before its slot frees), then 40,000 M a minute, two thirds of a worker.

| Setting | Default | Allowed | What it does | Production |
|---|---|---|---|---|
| `RATE_LIMIT_PER_MIN` | `120` | 1 to 100000 | Refill rate, in tokens per minute. | No |
| `RATE_LIMIT_BURST` | `60` | 6 to 100000 | Bucket size. At least 6, the cost of the dearest request, or that request could never pass; the service refuses to start below it. | No |
| `ASK_MAX_CONCURRENT` | `4` | 1 to 1000 | Asks and second opinions running at once, all keys. Beyond it: `503 busy`. | No |
| `ASK_MAX_PER_KEY` | `2` | 1 to 1000 | The same, per key. Beyond it: `429 too_many_asks`. | No |
| `BODY_IN_FLIGHT` | `8` | 1 to 1000 | Request bodies being received at once on the routes that take a file (`POST /v1/traces`, `POST /v1/ask`, `POST /mcp`), all keys, in uploads of `MAX_UPLOAD_MB`: 8 x 20 MB = 160 MB by default. Checked from `Content-Length` before the body is read (a body without one counts at its route's limit). Beyond it: `503 uploads_busy` with `Retry-After`, and the connection is closed. A JSON body there counts at most 64 KB, and a body of at most 64 KB is let in even when this is spent. | No |
| `BODY_STALL_MS` | `30000` | 1000 to 300000 | The window a counted request body's progress is judged over. A body that sends nothing for this long, or less than `BODY_MIN_KB_PER_S` on average over it, is dropped: `408 body_stalled` with `Connection: close`, and its share of `BODY_IN_FLIGHT` given back, so neither a declared but unsent body nor one that trickles in can hold the budget until `REQUEST_TIMEOUT_MS`. The first judgement comes one window after the body starts; a body that has all arrived is not judged again. | No |
| `BODY_MIN_KB_PER_S` | `16` | 0 to 10240 | The least a counted request body must deliver, in KB (1024 bytes) a second averaged over the last `BODY_STALL_MS`; below it the body is dropped as above. 16 is a quarter of a phone uploading at 64 KB a second, so a slow link with pauses still gets through. How long a whole body may take is still `REQUEST_TIMEOUT_MS`: a 20 MB file needs about 70 KB a second to arrive in the default 300 s. Someone holding a share on purpose now has to keep sending at least this much on each connection. `0` switches the floor off: then only a body that sends nothing for `BODY_STALL_MS` is dropped. | No |
| `BODY_IN_FLIGHT_PER_KEY` | `2` | 1 to 1000 | The same, per key (per client address with no key), at most `BODY_IN_FLIGHT`. Beyond it: `429 too_many_uploads`. A body is always let in when its key holds no other, so one file at the limit is never refused for its size alone. | No |

Every other route takes a body of at most 1 MB (`413 payload_too_large` at once when `Content-Length` says more), and a JSON body on the two upload routes at most 64 KB: the file goes as multipart (or `application/octet-stream` to `POST /v1/traces`).

Failed sign-ins are throttled separately and the numbers are fixed in code: about 10 quick failures from one address, then `429 rate_limited` for further wrong keys from it (one failure comes back every 3 s); a right key from the same address still works. An IPv6 address counts by its /64.

## AI agent

Off by default. With `AI_PROVIDER=off`, `/v1/ask` answers from code alone. The model never computes a distance and never changes the verdict ([architecture.md](architecture.md)).

| Setting | Default | Allowed | What it does | Production |
|---|---|---|---|---|
| `AI_PROVIDER` | `off` | `off`, `bedrock_mantle`, `anthropic` | Which provider runs the agent. | No |
| `BEDROCK_MANTLE_BASE_URL` | `https://bedrock-mantle.us-east-1.api.aws/v1` | `https://bedrock-mantle.<region>.api.aws/v1` (the `/openai/v1` form is also accepted) | Amazon Bedrock Mantle endpoint. Checked at startup **even when `AI_PROVIDER` is not `bedrock_mantle`**. Any other URL is refused unless its host is named in `AI_ALLOWED_HOSTS` (https only) or, outside production, `AGENT_ALLOW_NON_AWS=true`. | Only the AWS address, or an https host named in `AI_ALLOWED_HOSTS` |
| `BEDROCK_API_KEY` | none | the key | Required with `bedrock_mantle` (or `BEDROCK_API_KEY_FILE`). Never logged or returned. | No |
| `BEDROCK_API_KEY_FILE` | none | a file path | The key from a mounted file. | No |
| `BEDROCK_MODEL` | `openai.gpt-oss-20b` | 1 to 128 of letters, digits and `. _ : - /` | Model for `bedrock_mantle`. | No |
| `AGENT_API` | `chat` | `chat`, `responses` | Bedrock Mantle only: Chat Completions, or Responses (stateless, `store: false`). | No |
| `ANTHROPIC_API_KEY` | none | the key, no whitespace | Required with `anthropic` (or `ANTHROPIC_API_KEY_FILE`). Never logged or returned; `/v1/status` says only whether it is set. | No |
| `ANTHROPIC_API_KEY_FILE` | none | a file path | The key from a mounted file. | No |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | `https://` URL without credentials; `http://` only on a loopback address together with `AGENT_ALLOW_NON_AWS=true` | Anthropic API address. The API key and file text go to this host. | With `AI_PROVIDER=anthropic` the host must be `api.anthropic.com` or named in `AI_ALLOWED_HOSTS`; the `http://` test form is refused |
| `AI_ALLOWED_HOSTS` | none | comma separated host names, or `host:port` (no scheme, path, user or wildcard) | The only hosts besides the provider's own (`bedrock-mantle.<region>.api.aws`, `api.anthropic.com`) the model client may reach, always over https. Name a gateway here before pointing `ANTHROPIC_BASE_URL` or `BEDROCK_MANTLE_BASE_URL` at it in production. A host name alone means the default https port; name `host:8443` for another. In production loopback, link-local and unspecified addresses (`127.0.0.1`, `169.254.169.254` in any spelling, `localhost`) are refused. Both clients refuse HTTP redirects. The service logs the endpoint's host at startup. When the base URL is on such a host, the Legal dialog's Privacy section says the data goes to a service in between that receives what is sent to the AI service. It does not print the host, because the dialog is readable before sign-in. A host listed here that the base URL does not use changes nothing. Moving the base URL from the provider's own address to a gateway, or back, changes the terms version, so everyone is asked to agree again. | The way to reach a gateway; plain http is never allowed |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-6` | 1 to 128 of letters, digits and `. _ : - /` | Model for fault finding (`/v1/ask`). | No |
| `AGENT_MAX_STEPS` | `8` | 2 to 30 | Most model turns in one ask. | No |
| `AGENT_TIMEOUT_MS` | `30000` | 1000 to 600000 | Time allowed for one model call. | No |
| `AGENT_RETRIES` | `3` | 0 to 8 | Retries, with jitter, on a 429, a 5xx or a network error. | No |
| `AGENT_DEADLINE_MS` | `90000` | 5000 to 900000 | Total time for one ask, retries included. When it passes, the deterministic answer is returned with `fallback: true`. | No |
| `AGENT_REASONING_EFFORT` | `low` | `low`, `medium`, `high` | How hard the model thinks (Anthropic: `output_config.effort`). | No |
| `AGENT_MAX_OUTPUT_TOKENS` | `4096` | 256 to 65536 | Output budget per model call, thinking included. A truncated turn is retried once at twice the budget. | No |
| `AGENT_ALLOW_NON_AWS` | `false` | boolean | **Test doubles only.** Lets the model clients talk to a local stand-in server, over plain http, instead of the real provider. Logged as `PROTECTION OFF` at startup. | Always refused, `ALLOW_INSECURE=true` or not |

## AI second opinion

Off by default, Anthropic only, advisory. It needs `AI_PROVIDER=anthropic`, an Anthropic key and `REVIEW_ENABLED=true`; otherwise `POST /v1/traces/:id/review` answers `409 review_unavailable`. Each use is one model call with two pictures, billed to your Anthropic account.

| Setting | Default | Allowed | What it does | Production |
|---|---|---|---|---|
| `REVIEW_ENABLED` | `false` | boolean | Turns on the page's button and the review route. | No |
| `ANTHROPIC_REVIEW_MODEL` | `claude-opus-5-6` | 1 to 128 of letters, digits and `. _ : - /` | Model for the second opinion only. Fault finding keeps `ANTHROPIC_MODEL`. | No |
| `REVIEW_EFFORT` | `medium` | `low`, `medium`, `high` | How hard the second-opinion model thinks. | No |
| `REVIEW_DEADLINE_MS` | `60000` | 5000 to 600000 | Total time for one second opinion, retries included. Past it: `504 review_timeout`. | No |

## Read outside the schema

These are read by the code that needs them, not by `src/config.ts`. The service does not need either.

| Setting | Default | What it does |
|---|---|---|
| `BACKSCATTER_VENDOR_DIR` | found by walking up from `src/engine.ts` | Where the bundled engine files (`vendor/*.cjs`) are, if you moved them. |
| `EVAL_MODELS` | `openai.gpt-oss-20b` (`claude-sonnet-5-6` with the Anthropic provider) | Default model list for the `bsx eval run` command. |

The image also sets `NODE_ENV=production`. BackScatteR's own code does not read it.

## Common recipes

| Goal | Settings |
|---|---|
| Docker on your own computer, no key | `AUTH_MODE=local` (the Compose default), port published on `127.0.0.1` only |
| A server with keys, no gate | `AUTH_MODE=apikey`, `API_KEYS=<from openssl rand -hex 24>`, TLS in front, `TRUST_PROXY=1` (one proxy) only if that proxy is yours, or the proxy's ranges instead when it connects from a public address (a hop count ignores the header from a public peer, so every client would count as the proxy's own address) |
| Online behind a sign-in | `AUTH_MODE=proxy`, `AUTH_PROXY=...` and its settings, `TRUST_PROXY=1` (the number of proxies in front), or the proxy's ranges instead when it connects from a public address (see above), `AUTH_ALLOWED_DOMAINS` as a second check |
| Keep traces over a restart | `PERSIST_DIR=/data/traces` on an encrypted volume; `TRACE_TTL_MIN` still applies |
| AI agent on the Anthropic API | `AI_PROVIDER=anthropic`, `ANTHROPIC_API_KEY_FILE=/run/secrets/anthropic-key` |
| Add the second opinion | the line above plus `REVIEW_ENABLED=true` |
| Audit to a file | `AUDIT_LOG=/var/log/backscatter/audit.jsonl` on a volume that outlives the container |
