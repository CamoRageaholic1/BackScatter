# Data handling

What BackScatteR holds, where, and for how long; what it sends to an AI provider and when; what its logs keep; and how to delete a trace, all of your traces, or (an administrator, with a database) a person's account. Everything here is read from the code and from [SECURITY.md](../SECURITY.md). This page is a technical description, not a legal agreement; the terms and privacy notice shown in the page's Legal dialog are filled in from the running settings.

**The short version.** Uploaded traces live in the memory of one process for `TRACE_TTL_MIN` minutes (60 by default) and are gone after a restart, unless you set `PERSIST_DIR`. With `DATABASE_URL` they are rows in PostgreSQL and files under `BLOB_DIR` instead, kept `TRACE_RETENTION_DAYS` (365 by default) after their last upload, and each person or key who uses the service is a row, which an administrator can erase ([Erase a person](#erase-a-person)); the service then also counts its own use in fixed words and numbers ([Usage statistics](#usage-statistics)). Nothing leaves the process unless you switch on an AI provider. Even then, the raw file and its full sample data never leave. The service log holds no file text, file names, keys or client addresses; the audit log records client addresses on writes and on refused requests.

## What it holds

| Data | Where | How long | Who can read it |
|---|---|---|---|
| The uploaded `.sor` file (bytes) | Process memory. On disk only if `PERSIST_DIR` is set (`<dir>/<owner id>/<trace id>.sor`, mode `0600`) | `TRACE_TTL_MIN` after upload (default 60 min; maximum 7 days). The same file uploaded again renews it | The key or signed-in account that uploaded it (see [Who can see a trace](#who-can-see-a-trace)) |
| The parsed samples and the analysis (events, losses, the fault pick) | Process memory. Not written to disk: after a restart a persisted trace is analyzed again from its bytes | As the file | As the file |
| The file name (cleaned) | Memory; the metadata file on disk with `PERSIST_DIR` | As the file | As the file |
| Header text from the file: cable id, fiber id, locations A and B | Inside the analysis in memory; the metadata file on disk with `PERSIST_DIR` (cleaned and capped at 80 to 120 characters each) | As the file | As the file |
| Labels and hand-added events (a person's decisions) | Memory; the metadata file on disk with `PERSIST_DIR` | As the file; deleted with it | As the file |
| The expected length a person gave for a trace (meters, a number) | Memory; the metadata file on disk with `PERSIST_DIR` | As the file; deleted with it | As the file |
| With `DATABASE_URL`: a trace row in PostgreSQL (`traces`): the file name, the sha256, the cleaned header text (cable id, fiber id, locations A and B), the wavelength and end, the labels, the hand-added events, the expected length, the launch length, the last pass or fail, and when it was uploaded, last opened and expires | The database | `TRACE_RETENTION_DAYS` after the last upload of the file (default 365; uploading it again restarts the clock), then a sweep every 10 minutes deletes it; or a delete | The key or person that uploaded it; the people who run the database and its backups |
| With `DATABASE_URL`: the uploaded `.sor` file (bytes) | A file under `BLOB_DIR` (`<dir>/<organization id>/<xx>/<sha256>`, `0600` files in `0700` folders), one per distinct file, shared by the traces that use it | Until no trace uses it: the sweep or the delete of the last one removes it | Through a trace row only; the people who run the volume and its backups |
| With `DATABASE_URL`: a person or key row (`principals`) | The database: for a signed-in person the issuer and subject of the sign-in token (the account id), the email and name it states, the role and where it came from, the status, the first time seen and the last day seen; for a key its key id, role and the same times; one row for the no-key modes (`anon`) | Until an administrator erases it: then the email, name and last day seen are cleared and the row stays, marked erased, so the same sign-in is still refused ([Erase a person](#erase-a-person)) | Administrators (`GET /v1/admin/people`: these fields, never a trace or a file); the people who run the database |
| With `DATABASE_URL`: usage statistics (`usage_events`, one row per counted request; `usage_daily`, the counts per day) | The database: what kind of request, when, whether it worked and its error code, deterministic or AI, the kind of answer, the trace's wavelength and pulse width snapped to standard values, the AI model's configured name, the duration; the person or key's row id only with `STATS_PER_PERSON=true`. Never file text, file names, cable or fiber ids, locations, notes, trace ids or hashes, distances, IP addresses or keys ([Usage statistics](#usage-statistics)) | Raw events `STATS_RAW_DAYS` (90), daily counts `STATS_DAILY_DAYS` (730), pruned by the retention sweep; a person's raw events at once when an administrator erases them | Administrators (`GET /v1/admin/stats/*`), or `bsx stats` with the database's connection string; the people who run the database |
| With `DATABASE_URL`: each instance's analysis cache (the parsed samples and the analysis of traces it read) | Process memory, bounded by `TRACE_MAX_MB` | Up to an hour unused, or until pushed out; a restart empties it | Only through a request for a trace the caller owns |
| The measure workers' sample cache (the numbers the cursor tools read: the samples, their spacing and the event positions, no file text) | Each measure worker's memory, by the file's sha256: up to 32 traces and 32 MiB per worker | Until newer traces push them out or the worker or the process restarts. **Deleting or expiring a trace does not remove its cached samples** | Only through a measurement of a trace the caller owns and has just read |
| Reports and exports (PDF, CSV, the `.sor` with the corrected event table) | Built in memory for one request and sent. Never stored by the service | Not kept | The caller who asked |
| Rendered trace pictures (the PNGs behind the plot and the second opinion), up to 32 | Process memory, in a small cache | Until newer pictures push them out or the process restarts. **Deleting or expiring a trace does not remove its cached pictures.** They carry no file text | Only through a request for a trace the caller owns |
| API keys | The service keeps only SHA-256 digests, in memory. The keys themselves are in your environment or mounted files | Until restart | Not readable back from the service |
| Signed-in account details (behind a gate) | Taken from the gate's signed token on each request: a non-reversible account id, plus the email the token states. No password, no session store. With `DATABASE_URL` also a row per person (below) | The request. The email is kept in audit records, and with `DATABASE_URL` in the person's row | Audit readers; with `DATABASE_URL`, whoever can read the database |
| Client address (IP) | In memory for the rate-limit and failed-sign-in counters. Also written to the audit log, on the record of a write (upload, delete, label, hand-added event, expected length, an administrator's account change) and of each refused request | Counters: dropped after 10 idle minutes. Audit records: until you delete them | Counters: the service only. Audit records: whoever can read the audit log |
| Rate-limit and failed-sign-in counters | Process memory, keyed by key id, account id or client address | Dropped after 10 idle minutes; reset on restart | The service only |
| Audit records | The `AUDIT_LOG` file, or standard output as JSON lines marked `"log":"audit"` if it is not set (never through the log level) | Until you delete them. The service never prunes them | Whoever can read that file or output |
| Service log | Standard output | Whatever your platform keeps | Whoever can read your logs |
| In the browser: the terms version agreed to (`bs-terms`), that the storage notice was closed (`bs-notice`), the display unit and theme (`bs-units`, `bs-theme`, optional), and an API key typed into the page | `localStorage` for the four keys; a JavaScript variable for the key | Until cleared (the Legal dialog's **Reset saved choices** clears the unit, theme and notice; clearing the site's data clears all four); the key until the page is reloaded or the tab closes. The page and the server set no cookies and the page has no analytics, ads or third-party content (a server with a database counts its own requests: [Usage statistics](#usage-statistics)). Behind a sign-in gate, the gate and the account service (for example Microsoft or Google) set their own cookies | The person at that browser |

Not held anywhere: passwords or payment data. No log holds the trace's samples. A model's reply is returned to the caller and not stored (the second opinion included).

## Agreement to the terms

The web page asks each browser to agree to the terms of use before it can be used: a dialog with a short summary, a link to the full terms and one **I agree** button, in every `AUTH_MODE` (the no-key `local` and `lan` modes included). The click sends `POST /v1/terms/accept` with the terms version (scope `read`): `TERMS_VERSION` in `src/web/terms.ts`, then `+` and 8 hex of a digest of the Privacy text this server's settings fill in, for example `2026-12-15+a1b2c3d4`. The server writes a `terms_accept` audit record with that version and the usual who-fields, so the record names the text that was shown, and the page then keeps the version in `bs-terms`. A new version asks again: any change to the wording, and any change of setting that changes what the Privacy section says (an AI service turned on, the AI endpoint moved to or from a gateway, a database, another retention).

What that is, today, without a database:

- **A per-browser record plus the audit line.** The page's memory of the agreement lives in that browser only: another browser, a private window, or a browser whose site data was cleared asks again, and a browser that blocks storage asks on every visit. The server's record is the audit line. Its who-field is the API key's id, or the signed-in account (`key_id` and `user`) behind a gate; in the no-key modes (`local`, `lan`, `disabled`) it is `anon`, so the line says only that someone at a browser agreed, and when.
- **Not enforced by the server.** The server checks the version on the agreement call, but it does not refuse other requests from a caller that never agreed. A person who removes the dialog with the browser's developer tools can use the page without a record.
- **API and MCP clients are not asked.** Scripts, integrations and AI tools that call the API or `/mcp` with a key never see the dialog: their organization's agreement for that access covers them.

With `DATABASE_URL` the same holds today: the service records each person and key in the database, but not yet their agreement (the `principals` table has a column for it that nothing writes), and it does not refuse a person who has not agreed. Recording the agreement per person and version, and refusing requests until the current version is agreed, is planned with the database and not built.

## What a trace file can contain

A `.sor` file carries free text that its maker typed into the instrument: cable and fiber ids, locations, operator names, comments, sometimes ticket numbers. The trace itself fingerprints the plant, and the distance to a fault is critical-infrastructure detail. BackScatteR cannot tell which text is sensitive, so treat every uploaded trace as sensitive and every field above as holding it. The service cleans file text (control, direction-override, zero-width and unassigned characters removed, lengths capped) mostly to stop it being used as an instruction, not to remove personal data.

The sample files in this repository are public samples from open-source projects, and the evaluation traces are simulated on a fictional network. No customer data belongs in the repository.

## Who can see a trace

- **With API keys or a sign-in gate:** a trace belongs to the key (or the signed-in account) that uploaded it. Every route that takes a trace id, including comparison, the cable batch and the exports, answers another owner's id with `404 trace_not_found`, never `403`, so it does not even confirm the trace exists.
- **In the no-key modes (`local`, `lan`, `disabled`):** every client is the same owner. Anyone who can reach the service sees the same traces. That is why `local` serves only this computer and `lan` only private addresses ([auth.md](auth.md)).
- **On disk:** each owner has a folder named by a hash of its key (`k` plus 10 hex characters) or its account id. Files are `0600`, folders `0700`. The service does not encrypt them. Use an encrypted volume.
- **With `DATABASE_URL`:** the service does not encrypt the files under `BLOB_DIR` or the database rows (file names, header text, emails and names) at rest. Use an encrypted volume for `BLOB_DIR` and a database with encryption at rest.
- **In transit:** the service speaks plain HTTP and does not terminate TLS. Put TLS in front of it for anything beyond your own computer (the EKS template's load balancer does).

## What is sent to the AI provider

With `AI_PROVIDER=off` (the default) nothing is sent anywhere. With a provider set, two features can send data, and only when someone uses them. The provider is Anthropic (`api.anthropic.com`, or another https host you name in `AI_ALLOWED_HOSTS` and set in `ANTHROPIC_BASE_URL`) or Amazon Bedrock Mantle (`bedrock-mantle.<region>.api.aws`). In production the model client reaches only the provider's own host or a host named in `AI_ALLOWED_HOSTS`, always over https: a stray `ANTHROPIC_BASE_URL` is refused at startup instead of receiving your key and file text, and the service logs the AI endpoint's host when it starts. A gateway you run yourself is possible if you name it; check where such a gateway forwards. With the endpoint on such a host the page's Privacy section says so: the server sends the data to a service set up in between (not named, because the dialog is readable before sign-in), which receives the same data, and people are pointed to whoever runs the server to ask who runs it and what it keeps. A plain-http or non-AWS stand-in is accepted only outside production, with the test switch `AGENT_ALLOW_NON_AWS` ([configuration.md](configuration.md)).

| | The agent behind `/v1/ask` | The AI second opinion |
|---|---|---|
| When | A call to `/v1/ask`, `bsx ask` or the page's ask, with `AI_PROVIDER` not `off`, and not `deterministic_only` | Only when a person presses the button, calls `POST /v1/traces/:id/review` or runs `bsx review`. Needs `REVIEW_ENABLED=true` and `AI_PROVIDER=anthropic` |
| Provider | Bedrock Mantle or Anthropic, as configured | Anthropic only |
| Sent | The fixed system prompt; the technician's note, cleaned and cut to 1,000 characters; the trace id; the expected length if given; and the tools' compact results: event ids, distances, losses and reflectances, the verdict, next steps and warnings, all written by the code | Two PNG pictures of the trace (the whole trace, and the launch and far ends); and a JSON block with the trace settings, the event list, the code's own fault and pass or fail result, and cleaned file text: file name, cable and fiber ids, locations, operator, comment, event notes |
| File text | Only if the model calls `analyze_trace`: cable id, fiber id, locations A and B, operator, comment, supplier and date, each cut to 100 characters, in a field labelled as untrusted data | Always, as listed, in a field labelled as untrusted data. The pictures themselves carry no file text |
| Never sent | The `.sor` bytes, the full sample array, API keys, other owners' traces | The `.sor` bytes, the full sample array, API keys, other owners' traces |
| Kept by the service | Not kept. The tool trace keeps ids and numbers, never the model's free text | Not kept. Each use is audited as `review` (counts and kinds, no model text) |

Things worth knowing:

- **The note goes to the provider as typed** (after cleaning). Tell technicians not to put personal data or ticket details in it.
- **Pricing and retention are the provider's.** Each use is billed to your account with the provider, and how long the provider keeps what it receives is set by your agreement with them, not by BackScatteR. The Responses API option for Bedrock Mantle is called with `store: false`, so nothing is kept server-side between turns by that API.
- **The model cannot reach anything else.** The agent's tools accept only trace ids and event ids of the caller's own traces: no file paths, no URLs.
- **Outbound addresses.** With the AI off, the only outbound calls are a sign-in gate's public key fetches (no trace data), if you use one. Allow-list these if your network filters egress:

| Why | Address |
|---|---|
| Anthropic agent or second opinion | `api.anthropic.com` (or your `ANTHROPIC_BASE_URL`) |
| Bedrock Mantle agent | `bedrock-mantle.<region>.api.aws` |
| Gate keys: AWS load balancer | `public-keys.auth.elb.<region>.amazonaws.com` |
| Gate keys: Cloudflare Access | `<team>.cloudflareaccess.com` |
| Gate keys: Google IAP | `www.gstatic.com` |
| Gate keys: Entra ID | `login.microsoftonline.com` |
| Gate keys: Google ID tokens | `www.googleapis.com` |

What the second opinion does with the model's reply is described in [architecture.md](architecture.md); it never feeds the fault, the verdict or the next steps.

## What the logs keep

The service log and the audit log are described field by field in [operations.md](operations.md). In short:

- **Service log (standard output):** time, level, request id (always the server's own; the id a caller sent is kept as `client_id`), method, path without the query string, status and duration; the trace id and size at upload; the outcome flags of an ask. `Authorization`, `X-API-Key`, cookies and the gate's token headers are redacted. It holds **no** file names, file text, notes, keys, tokens or client IP addresses.
- **Audit log:** time, action, who (a key id, or the signed-in account's email), the request id, the trace id and its SHA-256, the event and its display distance, the expected length a person set (meters, or null when cleared), and a few flags. With `DATABASE_URL` also each look an administrator takes at the people list and each account they turn off, on or erase (`people_list`, `person_status`, `erase`), with the account's row id, never its email or name. **Client address:** the record of a write (upload, delete, label, hand-added event, expected length, an administrator's account change) and the record of each refused request (wrong or missing key, missing permission, cross-site, rate limit) carry the client's IP address, so misuse can be traced; the other records do not. Refusal records are bounded (one per address and reason per minute, 20 a minute in all, plus one summary a window naming the addresses left out). Uploads through the MCP tools or together with an ask carry no address. It holds **no** file text, file names, notes or model text. It is written whatever `LOG_LEVEL` is, to the `AUDIT_LOG` file or, without one, to standard output, where it shares the request log's stream and retention (addresses included); while the audit file cannot be written its records are copied to standard output too.

Both are written by your platform's log collection from there; the service does not ship them. The audit file is reopened on `SIGHUP` after a rotation ([operations.md](operations.md#the-audit-log)). Reads of a trace, measurements and grading are not audited.

## How to delete a trace

Automatically, every trace goes when its time is up: `TRACE_TTL_MIN` in memory and with `PERSIST_DIR`, `TRACE_RETENTION_DAYS` with `DATABASE_URL`. To delete one now:

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE \
  -H "Authorization: Bearer $KEY" http://127.0.0.1:8080/v1/traces/$ID
```

`204` means it is gone; the same id then answers `404 trace_not_found`. This needs the `locate` scope and removes the trace, its labels, its hand-added events and its kept expected length from memory and, with `PERSIST_DIR`, both of its files from disk. With `DATABASE_URL` it deletes the trace row, and the file under `BLOB_DIR` when no other trace uses it; the person or key row stays. It writes a `delete` audit record. `GET /v1/traces` lists the caller's trace ids.

**All of your traces at once** (ISC-56):

```sh
curl -s -X DELETE -H "Authorization: Bearer $KEY" http://127.0.0.1:8080/v1/me/traces
```

`DELETE /v1/me/traces` deletes every trace the key or signed-in person keeps, an expired one not yet swept included, and answers `{ "deleted": n }` (0 when there was none). Another key's or person's traces stay, and so does a file another one uploaded too: with `DATABASE_URL` the file under `BLOB_DIR` goes only when no other trace uses it; with `PERSIST_DIR` every file in the caller's folder goes. It needs the `locate` scope, as deleting one trace does, and writes one `delete` audit record with the count and the client's address. A delete-all that fails part way (with `DATABASE_URL` it commits in batches of 500, so some traces may already be gone) is recorded too, with `ok: false` and how it failed. Like deleting one trace, it leaves the person or key row ([Erase a person](#erase-a-person) clears what that row holds).

### Erase a person

With `DATABASE_URL`, an administrator (the `admin` scope, [auth.md](auth.md#roles)) can turn an account off or erase it ([api.md](api.md#administrators)):

- **Turn off** (`PATCH /v1/admin/people/{id}` with `{"status":"disabled"}`): every request of that account is refused with `403 account_disabled` from the next one on, whatever token or key it carries; `{"status":"active"}` lets it in again. Nothing is deleted.
- **Erase** (`POST /v1/admin/people/{id}/erase`): the account is refused for good (`erased`; nothing turns it back); its email, name and last day seen are cleared; every trace it kept and every file under `BLOB_DIR` only it used are deleted; with `STATS_PER_PERSON=true` its raw usage events are deleted, and its daily counts stay under its row id alone. The row stays with the sign-in's issuer and subject (or the key's id) and nothing else, so the same sign-in is refused and not recorded again as someone new. The status is set first, so an upload already under way stores nothing; an erase that stopped half way (the database or the disk failed) finishes when it is run again.
- Neither works on the administrator's own account (`409 cannot_change_self`: another administrator can) or on the no-key modes' shared owner (`409 no_key_owner`). An id of no account in this organization answers `404 person_not_found`.

Both are written to the audit log with the account's row id. An erase does not reach the audit log, the request log, exports already downloaded, anything sent to an AI provider, or backups.

Deleting does not remove:

- **cached trace pictures** in memory (up to 32), until they age out or the process restarts;
- **cached samples** in the measure workers (up to 32 traces a worker, numbers only), until newer traces push them out or the process restarts;
- with `DATABASE_URL`, **the person or key row** (until an administrator erases it), and a file under `BLOB_DIR` that another trace still uses;
- **audit and log lines**, which hold ids and hashes but no file content;
- **anything already sent** to an AI provider, or **exports** someone already downloaded;
- **backups** or snapshots of a `PERSIST_DIR` or `BLOB_DIR` volume, or of the database. Deleted files are unlinked, not overwritten.

To wipe everything held: restart the service (this clears memory, including the cached pictures and samples); with `PERSIST_DIR`, also empty that directory. With `DATABASE_URL` a restart deletes nothing: each person or key deletes their traces (`DELETE /v1/me/traces`; the files under `BLOB_DIR` go with the last trace that uses each), or an administrator erases the accounts. On the web page, each row of the trace list has a Delete action: it asks in the row first, then sends the same `DELETE` (the `locate` scope), and the list and the open trace follow.

## Usage statistics

With `DATABASE_URL` the service counts what it is used for (`src/db/usage.ts`), so the people who run it can see how much it is used, what fails and what the AI costs. Without a database nothing is counted.

**What is counted.** One event per request that uploads, asks (`/v1/ask`), gets a second opinion, deletes, labels, adds or removes an event, sets an expected length, exports (a report, CSV, labeled `.sor` or picture), compares, runs a cable batch, grades, calls an MCP tool or agrees to the terms, and one per refused request (no key or sign-in, a missing scope, too many requests, a turned-off account, a request from another site) that the audit log also records: at most one per client address and reason a minute, and at most 20 a minute per instance, so under a flood of refusals the count is a lower bound. Reads (the trace list, a trace, its samples, a measurement) and MCP's own handshake are not counted. Each event holds only:

| Field | Values |
|---|---|
| action | one of the 15 words above (`upload`, `ask`, `review`, `delete`, `mcp_tool`, `label`, `event_add`, `event_remove`, `expected_length`, `export`, `compare`, `cable`, `grade`, `terms_accept`, `refused`) |
| surface | `rest` or `mcp` |
| ok, status | whether it worked, and the service's own error code (`trace_not_found`, `rate_limited`, ...); any other text is written as `other` |
| source, fallback | an ask's answer from the code or the AI, and whether the AI's answer was set aside |
| outcome | `break`, `reaches`, `cannot_tell` (an ask), `pass`, `fail`, `not_graded` (a grade) |
| wavelength, pulse width | the trace's, snapped to the standard OTDR values (850 to 1650 nm; 3 ns to 20 us), else none |
| AI model | the configured model's name (`AI_MODEL`, `ANTHROPIC_REVIEW_MODEL`) when the AI was called; a name that is not a model id is written as `other` |
| duration | how long the request took, in milliseconds, at most an hour |
| when | the database's time (raw events), or the UTC day (daily counts) |
| who | the person or key's row id (`principals.id`), only with `STATS_PER_PERSON=true`; otherwise none |

**Never counted** (ISC-58): file text or file names, cable or fiber ids, locations, notes, model text, trace ids or hashes, distances, IP addresses, user agents or keys. The database itself refuses them: migration `0005_usage_vocab.sql` checks every text column of both tables against a fixed list of words, and the model's name against a model id's shape that cannot hold a 16-character trace id, a file name or a distance with its unit. `test/db-migrate.test.ts` reads the live schema and fails when a column is added to these tables, and tries each forbidden kind of value in each text column.

**How it is written.** In a queue of at most 1,000 events per instance, written every 2 seconds (sooner when half full) in one statement that adds the raw events and today's counts. It never slows or fails a request: when the queue is full, or the database refuses the write, the events are dropped and counted (`GET /v1/status`, `stats.dropped`). Refused requests are counted under the audit log's bound, one per address and reason a minute: the rest of a flood is not counted (the audit log's summary names how many were left out), so a flood that needs no key cannot fill the table faster than the sweep below empties it. Stopping the service writes what is queued before the database connections close.

**Per person.** `STATS_PER_PERSON=false` (the default) keeps the counts for the whole organization: no statistics row names anyone, and the admin route's `by=person` is refused. `true` adds the person or key's row id to each event, so an administrator sees each person's counts per day (uploads, questions, AI calls, second opinions, exports, grades, MCP calls, failed and refused requests) next to the email and name in that person's row. That is monitoring of staff: tell the people who use the service before turning it on, as some places require. The Legal dialog says which way the server counts. Turning it off later does not remove the ids already written: they go with the raw events after `STATS_RAW_DAYS` and with the daily counts after `STATS_DAILY_DAYS`. An administrator's erase deletes the person's raw events at once; their daily counts stay under their row id, which no longer holds an email or name ([Erase a person](#erase-a-person)).

**Who reads them.** An administrator (the `admin` scope) through `GET /v1/admin/stats/usage` and `/outcomes` ([api.md](api.md#administrators)); in the no-key modes, whoever runs `bsx stats` with the database's connection string ([configuration.md](configuration.md#usage-statistics-from-the-command-line)); and the people who run the database.

**How long.** Raw events `STATS_RAW_DAYS` (90 by default), daily counts `STATS_DAILY_DAYS` (730 by default), both 1 to 3650; the retention sweep (every 10 minutes, one instance at a time) deletes older rows, up to a million raw events a sweep. Database backups keep them until they expire.

## Settings that change this page

| Setting | Effect on data |
|---|---|
| `TRACE_TTL_MIN` | How long traces live (1 minute to 7 days) |
| `PERSIST_DIR` | Writes traces to disk. Off by default |
| `AI_PROVIDER`, `REVIEW_ENABLED` | Whether anything is sent to a provider |
| `AUDIT_LOG` | Where audit records go (a file, or standard output) |
| `LOG_LEVEL` | How much the service log says. It does not affect the audit log |
| `TRACE_MAX_PER_KEY`, `TRACE_MAX`, `TRACE_MAX_MB` | How many traces are kept before older ones are dropped |
| `DATABASE_URL` | Keeps traces, people and keys in PostgreSQL (with `BLOB_DIR`): a restart then forgets nothing. Off by default |
| `BLOB_DIR` | With `DATABASE_URL`: where the trace files are kept, on a persistent volume |
| `TRACE_RETENTION_DAYS` | With `DATABASE_URL`: how long a trace is kept after its last upload (1 to 3650 days, 365 by default) |
| `TRACE_QUOTA_PER_PERSON` | With `DATABASE_URL`: the most traces one person or key keeps (2000 by default); past it an upload is refused, nothing is dropped |
| `STATS_PER_PERSON` | With `DATABASE_URL`: whether usage statistics name the person or key of each event (off by default) |
| `STATS_RAW_DAYS`, `STATS_DAILY_DAYS` | With `DATABASE_URL`: how long raw usage events (90 days) and daily counts (730 days) are kept |

Full list: [configuration.md](configuration.md).

## Not covered here

Where your data lives follows where you run the service and which AI region you pick. This repository carries no data processing agreement, and no list of sub-processors other than the AI provider you choose to switch on. Ask the vendor for those.

## Retention

One table of how long each kind of data is kept today, which setting controls it, and how it is deleted. The earlier table, [What it holds](#what-it-holds), says where each thing lives; this one is about time and deletion. The numbers are the code's defaults (`src/config.ts`, `src/store.ts`).

| Kind of data | Kept today | Setting | How it is deleted |
|---|---|---|---|
| Uploaded traces in memory (the file bytes, the parsed samples and the analysis) | `TRACE_TTL_MIN` minutes after upload: 60 by default, 1 minute to 7 days. Uploading the same file again renews it. Dropped sooner, least recently used first, when an owner holds more than `TRACE_MAX_PER_KEY` (200; that one also removes the files), or the store holds more than `TRACE_MAX` (200) traces or `TRACE_MAX_MB` (512) megabytes (then the owner holding the most gives up its least recently used; only the memory copy goes, and with `PERSIST_DIR` the files stay until expiry). Without `PERSIST_DIR`, all gone at a restart. With it, a restart deletes nothing and the traces load again from disk | `TRACE_TTL_MIN`, `TRACE_MAX_PER_KEY`, `TRACE_MAX`, `TRACE_MAX_MB` | Expiry (a sweep every minute and on each upload), `DELETE /v1/traces/:id` or `DELETE /v1/me/traces` (all of the caller's). A restart empties the memory copy only |
| Traces under `PERSIST_DIR` (the `.sor` file and a small metadata file, mode `0600`) | The same time as in memory: the expiry is written into the metadata file, and a sweep every minute removes both files when it passes. A metadata file that cannot be read is removed one `TTL` after it was last written. Off by default; nothing is written to disk without `PERSIST_DIR` | `PERSIST_DIR`, `TRACE_TTL_MIN`, `TRACE_MAX_PER_KEY` (the oldest files of an owner go first) | Expiry, or `DELETE /v1/traces/:id`, which unlinks both files. Unlinked is not overwritten, and backups or snapshots of the volume are not touched |
| Labels, hand-added events and the expected fiber length a person gave (a number of meters, or none) | With their trace: memory, and the metadata file with `PERSIST_DIR`. A new length replaces the kept one; uploading the same file again keeps it | `TRACE_TTL_MIN` (as the trace) | Deleted with the trace. The length can also be cleared on its own by sending `expected_length_m: null` to `/v1/ask`, the grade or the cable batch (audited as `expected_length`) |
| Traces in the database (`DATABASE_URL`: the row with its labels, hand-added events and expected length, and the `.sor` file under `BLOB_DIR`) | `TRACE_RETENTION_DAYS` days after the last upload of the file: 365 by default, 1 to 3650. Uploading the same file again restarts the clock. A change of the setting applies to the traces already stored, at the first sweep after the restart. Never dropped to make room: past `TRACE_QUOTA_PER_PERSON` (2000) traces or `TRACE_BYTES_PER_PERSON` (2 GiB of files) an upload is refused. Each instance also holds the analysis of a trace it read in memory for up to an hour (`TRACE_MAX_MB`) | `TRACE_RETENTION_DAYS`, `TRACE_QUOTA_PER_PERSON`, `TRACE_BYTES_PER_PERSON` | A sweep every 10 minutes deletes expired rows, then the file once no trace uses it; or `DELETE /v1/traces/:id`, `DELETE /v1/me/traces` (all of the caller's) or an administrator's erase. A file whose removal could not run at the time (the database or the disk failed) is removed by a later sweep once it is an hour old. A removed file is unlinked, not overwritten, and database backups keep what they hold until they expire |
| People and keys in the database (`DATABASE_URL`: the `principals` table) | A row per signed-in person: the issuer and subject from the sign-in token (the account id), the email and name the token states, the role worked out from it and the last day seen. A row per API key (its key id, role and last day seen) and one for the no-key modes (`anon`). Kept until an administrator erases the account, whatever happens to its traces | None | An administrator's erase (`POST /v1/admin/people/{id}/erase`): the email, name and last day seen are cleared, the traces and files only it used are deleted, and the row stays, marked erased, with the issuer and subject (or key id) alone, so the same sign-in stays refused ([Erase a person](#erase-a-person)) |
| Usage statistics in the database (`DATABASE_URL`: `usage_events` and `usage_daily`; fixed words and numbers, [Usage statistics](#usage-statistics)) | Raw events `STATS_RAW_DAYS` days (90 by default), daily counts `STATS_DAILY_DAYS` days after their day (730 by default), 1 to 3650 each | `STATS_RAW_DAYS`, `STATS_DAILY_DAYS`, `STATS_PER_PERSON` (whether they name anyone) | The retention sweep every 10 minutes. Database backups keep them until they expire |
| Rendered trace pictures (up to 32 PNGs) | Until newer pictures push them out or the process restarts. Deleting or expiring a trace does not remove them. They carry no file text | None | A restart |
| Audit log as a file | Until you delete it. The service never prunes it | `AUDIT_LOG` (the path). Rotation is yours; `SIGHUP` reopens the file after a rename ([operations.md](operations.md#the-audit-log)) | You delete or rotate the file |
| Audit log as standard output (no `AUDIT_LOG`) | As long as your platform keeps its output, the same as the request log, client addresses included | `AUDIT_LOG` (setting it moves the records to a file) | Your platform's log retention |
| Request log (standard output) | As long as your platform keeps its output. The service does not rotate or ship it | `LOG_LEVEL` says how much is written, not how long it is kept | Your platform's log retention |
| The page's browser storage (`bs-terms`, `bs-notice`, `bs-units`, `bs-theme`) | On the person's device, until cleared. Never sent to the server, except the unit with each request (not kept) | None | **Reset saved choices** in the Legal dialog clears the unit, theme and notice; clearing the site's data in the browser clears all four. The agreement itself stays in the audit log as a `terms_accept` record |
| AI provider, when `AI_PROVIDER` is not `off` | Not kept by the service. The provider keeps what it receives under its own terms (below) | `AI_PROVIDER`, `REVIEW_ENABLED` | By the provider, under its terms. The service cannot delete it |

**The AI providers' own terms.** These are what the providers state; they are theirs, not BackScatteR's promise, and your agreement with them governs. Check the pages again before you rely on them.

- **Anthropic** says it deletes API inputs and outputs within 30 days by default and does not train on them: <https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data> and <https://www.anthropic.com/legal/commercial-terms>.
- **Amazon Bedrock** says it does not use inputs or outputs to train models: <https://aws.amazon.com/bedrock/faqs/>. This page states nothing about how long Bedrock keeps them.

**With the database (`DATABASE_URL`).** A trace, its labels, hand-added events and expected length are kept `TRACE_RETENTION_DAYS` (default 365) after its last upload, then deleted with its file (unless another trace uses the same file) by a sweep every 10 minutes. When the setting changes, the first sweep after the restart gives every stored trace the new period from its own last upload, shorter or longer, and deletes the ones already past it. One person or key keeps at most `TRACE_QUOTA_PER_PERSON` (default 2000) traces and `TRACE_BYTES_PER_PERSON` (default 2 GiB) of files: past either an upload is refused, and nothing is deleted to make room. For each person signed in through the gate the database keeps the token's issuer and subject (the account id), the email and name the token states, the role worked out from it, and the last day seen; for each API key its key id, role and last day seen; and one row for the no-key modes (`anon`). These rows stay until an administrator erases the account ([Erase a person](#erase-a-person)). Each person or key can delete all of their traces at once (`DELETE /v1/me/traces`). The service also counts its own use in fixed words and numbers ([Usage statistics](#usage-statistics)). Not built yet: deleting a customer's data when the contract ends in one command (until then, erasing each account, or dropping the database and `BLOB_DIR`). Database backups are the operator's; deleted data stays in them until they expire. With a database the Legal dialog tells each person the same (ISC-59): how long traces are kept (from `TRACE_RETENTION_DAYS`) and the quota, what is kept about them, the usage counts and whether they name anyone (from the `STATS_*` settings), that administrators see those counts (no file content) and the people list but cannot open a trace, how to delete their traces (one at a time on the page, or `DELETE /v1/me/traces`) and that an erase goes through the administrator, normally their employer, what an erase removes and that the audit log keeps its records, that deleted data can stay in backups until they expire, and that a company running or hosting the service for their organization holds the data for that organization. One `BLOB_DIR` goes with one database: back them up and restore them together, to the same point. A database restored to an earlier point, or a copy of it (a clone, a disaster-recovery drill) started on the same `BLOB_DIR`, has no row for the files uploaded since, and its retention sweep removes those files after an hour; the traces then read as absent if the newer database comes back. Give a copy its own copy of the folder.

## Telecom customer network information

Carrier customers are bound by rules on customer network information (47 U.S.C. 222; Maine 35-A M.R.S. 9301) and pass them to their vendors by contract. That is from the owner's legal research, which is research and not legal advice, and what the contract must say is for a lawyer ([vendor-checklist.md](vendor-checklist.md)). This section says only where text that could identify a subscriber or an address can exist in this product, and where the code never lets it go.

**Where such text can exist.** Only in text a person or an instrument typed:

- **The uploaded file's own text fields:** cable id, fiber id, locations A and B, operator, comment, supplier and date, and the event notes in the file. The file name is also text the uploader chose.
- **The note a technician types** with a question to `/v1/ask`, `bsx ask` or the page's ask (cleaned and cut to 1,000 characters). It is not stored by the service. With an AI provider on, it goes to the provider as typed ([What is sent to the AI provider](#what-is-sent-to-the-ai-provider)).
- **A request id a client chooses:** a caller can send `X-Request-Id` (8 to 64 characters of letters, digits and `._:-`). The server uses its own id and keeps the client's as `client_request_id` in the audit log and `client_id` in the service log. A client could put text of its own there, such as a name and a street number, so those two fields are not guaranteed free of such text.
- Labels, hand-added events and the expected length carry no free text: a label is one role from a fixed list, a hand-added event is a position and the numbers measured there, and the expected length is a number. A technician cannot type a name or an address into either.

The service keeps the file text with the trace, returns it to the caller who owns the trace, and prints some of it in that caller's PDF and CSV exports. With the AI on, it can also go to the provider (the agent only if the model calls `analyze_trace`; the second opinion always). Nothing in the product can tell which of it names a subscriber.

**Where the code never puts it.**

| Place | Held by | Test |
|---|---|---|
| The service log | `src/http/app.ts` logs no file text, file names, notes or query strings | `test/service.test.ts`, "never logs keys, file contents or query strings" |
| The audit log | Every field is on an allowlist with a value pattern, so a value that does not match is dropped | `test/service.test.ts`, "append-only audit log: who, which trace, which event; no file text"; `test/audit-log.test.ts`, "drops values that are not the plain shape: no file text, model text or injected line can ride along" |
| Tool summaries (MCP and agent) | File text goes only into a field labelled as untrusted data, never into the one-paragraph `summary` | `test/service.test.ts`, "wraps .sor text as untrusted data and keeps outputs compact" |
| Parser warnings | Text from the file is quoted only when it is a plain identifier | `test/sor-warning-text.test.ts` |
| Cable batch notes, warnings and steps | Built from numbers and fixed words | `test/multi-cable.test.ts`, "no file text in notes, warnings or steps" |
| The planned statistics | The tables exist in the schema (`migrations/0001_init.sql`, with a check on the action names) but nothing writes to them yet. They are meant to hold counts and numbers only. No test holds that line yet, and one should come with the database | none yet |

The one exception to the first two rows is the client-chosen request id above. What these tests check is the line above, not that the text is harmless: file text still sits in the trace, the exports and, with the AI on, the provider's side.
