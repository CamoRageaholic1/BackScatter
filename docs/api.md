# REST API

Base URL: wherever the service listens (default `http://127.0.0.1:8080`). The OpenAPI 3.1 document is at `GET /openapi.json` (generated from the same zod schemas that validate requests).

## Conventions

- **Auth**: `Authorization: Bearer <key>` or `X-API-Key: <key>` on every route except `GET /healthz`, `GET /` (the page shell), the favicon, `GET /.well-known/security.txt` (the security contact, fixed text) and the page's brand and font files (`/brand/...` and `/fonts/...`; the page asks for them as `?v=<hash>` URLs, so a changed logo or font gets a new address and is never served stale). Missing or wrong key: `401 unauthorized`. Behind a sign-in gate (`AUTH_MODE=proxy`) the gate's signed token is the credential, and API keys, when configured, still work for scripts; with `AUTH_MODE=local` no key is needed from this computer. See [auth.md](auth.md).
- **Scopes**: `API_KEYS=key:read+locate` limits a key. `read`: status, the key's own traces and their samples and pictures, OpenAPI, and the workbench reads (cursor measurements, grading, shot quality, profiles, comparisons, the cable batch, reports and exports). `locate`: `POST /v1/traces` (upload), labels and hand-added events (`POST` and `DELETE` on `/v1/traces/:id/labels` and `/v1/traces/:id/events`), `DELETE /v1/traces/:id`, `DELETE /v1/me/traces`, `/mcp`. (The scope keeps the name `locate` so existing keys keep working.) `ask`: `/v1/ask` and `POST /v1/traces/:id/review`; `/v1/ask` with a file attached (multipart) stores the file, so it also needs `locate` (`403 forbidden` before the file is read). A key without a suffix has all three; a missing scope is `403 forbidden`. `admin`: everything under `/v1/admin` (the usage statistics and the people list; see [Administrators](#administrators)); never part of the default, only `key:...+admin` or a signed-in admin (docs/auth.md, Roles) has it. Scope and rate-limit cost follow the route the request matches, however its path is spelled (`/v1/%74races` is `/v1/traces`). `/v1/status` shows the scopes of the calling key.
- **Audit**: uploads, asks, second opinions (`review`), deletes, label changes (`label`), hand-added events (`event_add`, `event_remove`), comparisons and cable batches (`compare`, `cable`), downloads (`export`, including the trace pictures), the page's agreement to the terms of use (`terms_accept`) and refused requests (`refused`: 401, 403, cross-site, 429) are recorded as JSON lines (`AUDIT_LOG`, or standard output marked `"log":"audit"`; whatever `LOG_LEVEL` says): key id, trace sha256, the event id and its display distance, whether the answer was deterministic or the model's, the export format. Writes and refusals also carry the client's address. No file text. If the audit file cannot be written the service keeps serving and the records go to standard output; with `AUDIT_REQUIRED=true` requests that must be audited get `503 audit_unavailable` after 30 s ([operations.md](operations.md#the-audit-log)).
- **Errors**: always JSON, always this shape, with the request id to quote. The message is plain language: what went wrong and what to do next.

  ```json
  { "error": { "code": "trace_not_found", "message": "No trace 0123456789abcdef. Traces expire after 60 minutes; upload the file again.", "request_id": "5f0c..." } }
  ```

  Validation errors add `issues: [{ path, message }]`. Every `429` and `503` also carries a `Retry-After` header (whole seconds to wait; 5 when the service has no better estimate), and the web page honors it when it retries an upload.
- **Request ids**: every response has `X-Request-Id`, an id the server generates (it is the `request_id` in errors, logs and the audit log). Send your own `X-Request-Id` (8 to 64 of `A-Za-z0-9._:-`) to correlate: it comes back in the `X-Client-Request-Id` response header and as `error.client_request_id` in error bodies, and is kept as `client_id` in the service log and `client_request_id` in the audit log, but never replaces the server's id.
- **Rate limit**: per key token bucket (`RATE_LIMIT_PER_MIN`, `RATE_LIMIT_BURST`); `429 rate_limited` with `Retry-After`. Uploads, `/v1/compare`, the fiber PDF and the trace picture cost 2 tokens, `/v1/cable` and the cable reports 4, `/v1/ask` 5, `/v1/traces/:id/review` 6. An MCP tool call costs what its HTTP route costs: `analyze_trace` with `sor_base64`, `compare_traces` and `trace_plot` 2, `cable_summary` 4, the others 1; a `POST /mcp` body over 1 MB (or sent without `Content-Length`) costs at least 2, taken before the body is read, and the rest is taken before the tool runs. A measurement costs 1 token whatever its number of tools; its work is counted by a measurement work budget per key instead (`429 rate_limited` with `Retry-After`; [configuration.md](configuration.md#rate-and-ask-limits) has the numbers).
- **Units**: JSON numbers are meters for OTDR distances (`*_m`: display distance with the IOR set on the unit), dB for loss, negative dB for reflectance. The words and files the server writes for a person (the `/v1/ask` answer, next steps and warnings, grading, comparison and cable text, worked steps, the CSV and PDF) follow `units=ft|m`: a query parameter on any `/v1` request, or `units` in a JSON body. Feet show 0 decimals with thousands separators (1 decimal under 100 ft) and add `(x.xx mi)` at one mile or more in the long style; meters show 1 decimal, and kilometers with 3 decimals from 10 km. The default is `DEFAULT_UNITS` (`ft`). Anything else is `400 invalid_units`. The CSV headers name the unit (`distance_ft`, `length_ft`, `worst_event_ft`, `fault_ft`, or the `_m` names). The `.sor` export keeps its data whatever the unit. Request fields that are distances (`expected_length_m`, `launch_m`, `x_m`, `a_m`, `b_m`, `receive_cable_m`) are always meters.
- **Traces** are scoped to the API key (or signed-in account) that uploaded them and expire `TRACE_TTL_MIN` minutes after upload. A key (or signed-in account) holds at most `TRACE_MAX_PER_KEY` (default 200) traces; the oldest of its own goes first. Another key's trace id is `404 trace_not_found`, on every route that takes one. With `DATABASE_URL`: traces are kept `TRACE_RETENTION_DAYS` (default 365) after their last upload, a key or account keeps at most `TRACE_QUOTA_PER_PERSON` (default 2000) traces and `TRACE_BYTES_PER_PERSON` (default 2 GiB) of files, and an upload past either is refused with `409 quota_exceeded` (nothing is dropped); another key's, another person's and another organization's trace id is the same `404`. `GET /v1/traces` then lists every trace the caller keeps (`TRACE_QUOTA_PER_PERSON` is at most 10,000).

Common error codes: `invalid_request`, `invalid_units`, `invalid_json`, `invalid_trace_id`, `missing_file`, `empty_file`, `too_many_files` / `too_many_parts`, `invalid_label`, `invalid_profile`, `unknown_event`, `too_many_events`, `bad_url` (400; `bad_url`: a broken percent escape in the path, answered before sign-in is checked), `path_too_long` (414, a part of the path over the router's limit), `body_stalled` (408, the request body sent nothing, or less than `BODY_MIN_KB_PER_S` (16 KB a second) on average, over the last `BODY_STALL_MS` (30 s by default): the request is dropped and the connection closed; send it again, as the page does by itself up to twice), `unauthorized` (401), `signin_required` (401, behind a gate: no valid sign-in, the message says why), `forbidden` (403, missing scope), `account_not_allowed` (403, not in `AUTH_ALLOWED_DOMAINS` / `AUTH_ALLOWED_EMAILS`), `account_disabled` / `people_limit_reached` / `account_not_recorded` (403, with `DATABASE_URL`: the person or key was turned off; a new person past `PEOPLE_MAX`; a sign-in with no issuer or subject the database can record), `cross_site` (403, a state-changing request from another site's page), `not_local` (403, `AUTH_MODE=local` reached from outside this computer), `trace_not_found`, `event_not_found` (404), `review_unavailable` (409), `terms_outdated` (409, `POST /v1/terms/accept` with a version that is not the current one, or a write whose `X-Terms-Version` request header names another version than the server's), `quota_exceeded` (409, with `DATABASE_URL`: an upload past `TRACE_QUOTA_PER_PERSON` traces or `TRACE_BYTES_PER_PERSON` bytes of files; nothing changed), `labels_would_be_lost` (409, `POST /v1/ask` with a file or MCP `analyze_trace` storing a file again with another `launch_m` would drop a label or more: nothing changed; the message names them), `trace_changed` (409, `POST /v1/traces/:id/events`: the trace changed three times while the event was being measured; nothing was written, add it again), `payload_too_large` (413: a file over `MAX_UPLOAD_MB`, a JSON body over 64 KB on `POST /v1/traces` or `POST /v1/ask`, any other body over 1 MB), `unsupported_media_type` / `not_sor` (415), `host_not_allowed` (421), `unreadable_sor` / `analysis_failed` / `analysis_timeout` (422), `cable_timeout` / `cable_failed` (422, `POST /v1/cable`, the cable files and MCP `cable_summary`: the batch was stopped at `ANALYZE_TIMEOUT_MS`, or its worker stopped), `not_same_fiber` (422, `/v1/compare` bidirectional: the two lengths differ too much to be one fiber), `no_fault` / `no_end` / `span_invalid` / `export_failed` (422), `rate_limited` / `too_many_asks` / `too_many_analyses` / `too_many_uploads` (429, with `Retry-After`; `too_many_uploads`: this key is already sending `BODY_IN_FLIGHT_PER_KEY` uploads' worth, refused before the body is read and the connection closed), `review_failed` (502), `auth_unavailable` / `analyzer_busy` / `busy` / `uploads_busy` / `shutting_down` / `store_unavailable` (503, `store_unavailable` with `DATABASE_URL` when the database cannot answer; with `Retry-After`: retry shortly), `review_timeout` (504), `storage_full` (507, the disk the trace files are kept on is full; nothing was stored), `internal_error` (500).
The measure pool (`measure_busy` 503, `too_many_measurements` 429, `rate_limited` 429, all with `Retry-After`; `measure_timeout` 422) answers on the measuring routes (`/measure`, `POST /v1/traces/:id/events`). A fault answer (`find_fault`, `describe_event`, `/v1/ask`, the reports and exports) never fails because the pool is busy: its possible-gainer check waits at most a few seconds for a worker, and when it is not read the answer says so at low confidence. The trace picture (`plot.png`, MCP `trace_plot`) draws its fault line from that answer, so a busy pool does not take the line away either. The AI second opinion keeps its observations without the code's readings, with a warning that says why: its readings wait at most a few seconds for a worker too.

## Endpoints

### GET /healthz

No auth. Two checks on one path:

- `GET /healthz`, the **liveness** check: `200 { "ok": true }` while the process answers, also while it shuts down. For the container health check and the liveness probe.
- `GET /healthz?ready=1`, the **readiness** check (should new work be sent here?): `200 { "ready": true }`, or `503 { "ready": false }` with `Retry-After: 5` while the service is starting, from the moment it begins to shut down, and, with `DATABASE_URL`, while the database does not answer a `SELECT 1` within 1.5 s (asked at most once every 2 s, so probes cannot load it). The body is fixed and never says why; the service log does. For load balancers and the readiness probe. Any other value of `ready` is `400 invalid_request`.

Both answers carry `Cache-Control: no-store`. After `SIGTERM` the server stops listening, so a probe on a new connection gets a connection error rather than either answer ([operations.md](operations.md#stopping)).

### GET /v1/status

```json
{
  "service": "backscatter-api", "version": "2.4.2", "environment": "production", "terms_version": "2026-12-15+a1b2c3d4",
  "auth": { "mode": "proxy", "via": "gate", "key_id": "u1a2b3c4d5e6f7a8", "scopes": ["read", "locate", "ask"], "user": "tech@example.com", "name": "A. Tech", "gate": "cloudflare" },
  "ai": { "provider": "anthropic", "model": "claude-sonnet-5-6", "api": "messages", "max_steps": 8, "review": { "available": true, "model": "claude-opus-5-6" } },
  "store": { "entries": 3, "held": 2, "persist": "memory", "ttl_min": 60 },
  "limits": { "max_upload_mb": 20, "trace_max_per_key": 200, "rate_limit_per_min": 120 },
  "mcp": { "http": "/mcp", "file_root": false },
  "stats": { "per_person": false, "queued": 0, "written": 1532, "dropped": 0 },
  "config": { "...": "the settings, with every secret left out" }
}
```

`mcp.file_root` says whether the MCP `analyze_trace` tool offers `file_path` on this transport: over HTTP it is always `false`, whatever `MCP_FILE_ROOT` is set to, because `file_path` is offered only over stdio. `ai.review.available` is true only when the operator turned the AI second opinion on (`REVIEW_ENABLED=true`, `AI_PROVIDER=anthropic`, a key set); the page shows its button only then. `store.held` is how many traces the calling key holds now and `limits.trace_max_per_key` is `TRACE_MAX_PER_KEY` (default 200): past it, that key's oldest trace is dropped for each new one. `store.persist` is `memory`, `disk` (`PERSIST_DIR`) or `database` (`DATABASE_URL`); with `database`, `store.ttl_min` is `TRACE_RETENTION_DAYS` in minutes, `limits.trace_max_per_key` is `TRACE_QUOTA_PER_PERSON`, and past it a new upload is refused (`409 quota_exceeded`) instead of dropping the oldest. With `database` only, `limits.trace_bytes_per_person` is `TRACE_BYTES_PER_PERSON` in bytes (default 2147483648, 2 GiB; `null` when it is `0`, no byte limit): an upload that would take the caller's stored files past it is refused the same way. Without a database the field is not there. `stats` is the usage statistics queue, with a database only (`null` without one, when nothing is counted): `per_person` is `STATS_PER_PERSON`, `queued` the events waiting to be written (every 2 seconds), `written` and `dropped` the events written and lost since the instance started. An event is dropped, never waited for, when the queue (1,000 events) is full or the database refuses the write, so a rising `dropped` means the statistics undercount while requests still work ([data-handling.md](data-handling.md#usage-statistics)). The page reads `store.held` and `limits.trace_max_per_key` to warn before a big upload (its Your traces row), and shows `limits.trace_bytes_per_person`, when it is there and above 0, as its Storage row (for example `up to 2 GiB`). Nothing here carries a secret; the AI key shows only as set or not set.

### POST /v1/terms/accept

Every answer except an MCP tool call (`POST /mcp`, which writes its own headers) carries the current terms version in an `X-Terms-Version` header (and `/v1/status` in `terms_version`): the web page compares it with the version it shows and asks again when they differ.

The page also sends the version it agreed to, as an `X-Terms-Version` request header. When a request carries that header with another version than the server's, every method except `GET`, `HEAD` and `OPTIONS` is refused with `409 terms_outdated` after sign-in and before anything is done (no upload stored, no model call, no label changed), and the refusal is audited like the others. So a tab opened before the terms changed cannot send data under the old ones; the 409 carries the current `X-Terms-Version`, which makes the page ask again. Reads stay open, and `POST /v1/terms/accept` checks the version in its own body instead. A client that does not send the header is not affected.

The web page's click to accept the terms of use. Before a browser has agreed to the current terms version, the page shows the terms in a dialog that blocks the rest of the page, and **I agree** sends this request. Scope `read` (any credential the server accepts, including the no-key modes); rate-limit cost 1.

```json
{ "version": "2026-12-15+a1b2c3d4" }
```

`200`: `{ "accepted": true, "version": "2026-12-15+a1b2c3d4", "accepted_at": "2026-12-15T15:04:05.000Z" }`, and one `terms_accept` audit record with `terms_version` and the usual who-fields (`key_id`, `user` behind a gate, `request_id`, `client_request_id`; no client address). Only the version the page shows is accepted: `TERMS_VERSION` in `src/web/terms.ts` (the wording), then `+` and 8 hex of a sha256 of the Privacy text this server's settings fill in (`termsVersionOf` in `src/web/legal.ts`), so a setting that changes what the Privacy section says is a new version; any other well-formed version is `409 terms_outdated` (reload the page and read the current terms), and nothing is recorded. A malformed body is `400 invalid_request`. With `AUDIT_REQUIRED=true` and the audit file failing, it is refused with `503 audit_unavailable` like the other audited requests.

API and MCP clients are not asked to accept anything: their organization's agreement for that access covers them. What this records, and what it does not, is in [data-handling.md](data-handling.md#agreement-to-the-terms).

### POST /v1/traces

Upload and analyze one `.sor` file.

- `multipart/form-data` with the file in field `file` (optional field `launch_m`: the distance in meters that the OTDR itself shows at the end of the launch cable; **if it shows 0 there, leave `launch_m` out**, or a bad connector can read PASS and a good fiber FAIL, see [pass-fail.md](pass-fail.md)), or
- `application/octet-stream` with the raw bytes (optional `?name=shot.sor`, `?launch_m=1000`, or header `X-File-Name`).

`201`:

```json
{
  "id": "1789da07bf0b7cdb",
  "trace": { "id": "...", "fileName": "shot.sor", "sha256": "...", "meta": { "wavelengthNm": 1550, "pulseNs": 100, "ior": 1.4682, "cableId": "F2", "...": "..." },
             "events": [ { "id": "sor-3", "source": "sor", "type": "end", "xM": 7387.8, "lossDb": null, "reflDb": null, "flags": ["confirmed-by-engine"] } ],
             "sorEvents": [], "engineEvents": [], "endM": 7387.8, "launch": { "detected": true, "xM": 1000.0, "note": "..." }, "warnings": [] },
  "fault": { "event": { "id": "sor-3", "...": "..." }, "why": "The fiber ends at 24,238 ft ...", "alternatives": [] },
  "expected_length_m": null,
  "expires_at": "2026-09-24T07:10:00.000Z",
  "carried": { "labels_kept": [ { "event_id": "sor-2", "role": "splice" } ], "labels_dropped": [ { "event_id": "eng-1", "role": "bend", "reason": "..." } ], "events_kept": [ "man-1" ] }
}
```

`trace.scaleUnknown` is `true`, and otherwise absent, when the file does not show the scale of its distances: they can be ten times off. No event, break or end is then placed on the trace, `warnings` says why, and it is NOT GRADED. Adding an event by hand to it, or comparing it, answers `422 scale_unknown`.

`expected_length_m` is the length the server keeps for the trace ([below](#the-expected-length-the-server-keeps)): null for a new file, and the kept one when the same file is uploaded again, which keeps it as it keeps labels. `carried` is optional and appears only when the upload replaced a trace of the same file that held labels or hand-added events (see below). `reused` appears only when the stored analysis was reused.

The trace id is the first 16 hex characters of the file's sha256. Uploading the same bytes again with the same key reuses the analysis (and refreshes the expiry); the answer then has `"reused": true`, and the labels and hand-added events kept on that trace come back with it (the page says so and offers Undo). With another `launch_m` the trace is analyzed again and its labels and hand-added events that are still valid come along. This route is a person's own upload, so it goes ahead even when a label cannot be kept: the answer is `201`, the `carried` field lists what was kept (`labels_kept`, `events_kept`) and what was dropped (`labels_dropped`, each with its event id, role and a plain-language `reason`), and the trace's `warnings` say so too. `POST /v1/ask` with an attached file and the MCP `analyze_trace` tool never remove a label: for them the same replace answers `409 labels_would_be_lost`, naming the labels, and changes nothing (change those labels first, or upload through this route). Parse and analysis run in worker threads with a hard timeout (`ANALYZE_TIMEOUT_MS`, default 10 s). The engine's raw result is never returned. Text from the file (`meta.comment`, `cableId`, ...) is cleaned of control characters and length-capped.

```sh
curl -s -H "Authorization: Bearer $KEY" -F file=@shot.sor http://127.0.0.1:8080/v1/traces
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/octet-stream' --data-binary @shot.sor 'http://127.0.0.1:8080/v1/traces?name=shot.sor'
```

### GET /v1/traces

The calling key's own stored traces, oldest upload first, to rebuild the page's trace list after a reload. Scope `read`. Another key's traces never appear.

```json
{ "traces": [ { "id": "1789da07bf0b7cdb", "file_name": "shot.sor", "wavelength_nm": 1550, "cable_id": "F2", "fiber_id": "001", "location_a": "...", "location_b": "...",
                "points": 15672, "end_m": 7387.8, "length_m": 6387.8, "graded": { "pass": true }, "expected_length_m": 8000, "last_used_at": "2026-09-24T06:10:00.000Z", "expires_at": "2026-09-24T07:10:00.000Z" } ],
  "count": 1 }
```

`graded` is the latest grade's pass or fail, null until the trace has been graded. A grade with no verdict (not graded, or cannot tell whether the fiber reaches its expected length) clears it back to null, as do a label change and a hand-added event, so a reloaded page never shows an outdated Pass. Every grade is computed at the kept expected length (below), so `graded` is never a length-blind Pass over a length-aware Fail: a grade or a cable batch without a length grades at the kept one. `expected_length_m` is that kept length, or null. Text from the file (`cable_id` and so on) is cleaned and length-capped.

#### The expected length the server keeps

<a id="put-v1tracesidexpected-length"></a>`PUT /v1/traces/:id/expected-length` with `{ "expected_length_m": 8000 }` keeps that length for the trace (1 to 400000 m past the launch cable), and `{ "expected_length_m": null }` forgets it. It answers `200 { "trace_id": "...", "expected_length_m": 8000 }` and does nothing else: no grade, no ask, no model call. Scope `read` (as the grade), rate cost 1, one `expected_length` audit record per change (none when the length was already that). A bad value is `400 invalid_request`, and another key's trace `404 trace_not_found`. It is REST only: no MCP or agent tool sets the length.

The server keeps, per trace, the last expected length a person gave for it, so every answer about the trace rests on the same length. It is set only by `PUT /v1/traces/:id/expected-length` (below) and by `expected_length_m` on `POST /v1/ask`, `POST /v1/traces/:id/grade` and `POST /v1/cable` (each fiber of the batch): a number (1 to 400000 m past the launch cable) replaces the kept one, `null` clears it, and leaving the field out keeps it as it is. No MCP or agent tool sets it; their `expected_length_m` is used for that call only. It comes back as `expected_length_m` (a number, or null) with the upload reply, `GET /v1/traces/:id`, the label and event routes, and each `GET /v1/traces` row. Every verdict path that is not given a length uses it: `/v1/ask`, the grade, the cable batch (fiber by fiber), the fiber PDF and CSV, and the cable files; a length in the request or the query wins. Each reply that used a length says which, so a client can show the same one: `expected_length_m` (a number, or null for none) on the grade and the `/v1/ask` replies, on each fiber of the `/v1/cable` reply's `grades`, and on the trace read; and the header `x-expected-length-m` (meters, or `none`) on `GET /v1/traces/:id/report.pdf` and `events.csv`.

The page shows the server's length in its length box whenever a trace opens, and whenever a reply says another one (a second tab, or another client, may have set it). A box the person has not edited sends no length, so the page never drops a stored length the person has not seen; a box the person edited sends its number, or null when they emptied it, before the page grades, summarizes the cable or saves a file: with a grade on screen on the new grade, otherwise with `PUT /v1/traces/:id/expected-length`. A write that fails is shown, remembered for that trace (its row in the trace list says the length is not saved) and sent again at the next action; before the cable summary or the cable files the page sends every such length of the traces involved, and when one still fails the action does not run and the page names the trace. A tab that is shown or focused again reads the open trace once more and shows the server's length (at most one read at a time and one every 3 seconds). While a length is not saved, the browser asks before the page is left or reloaded; the page keeps that length in no browser storage. A change writes an `expected_length` audit record (the trace, its SHA-256, the new length or null, and the client address, as a label does), and clears `graded`, since a grade at the old length no longer stands. With `PERSIST_DIR` it is kept in the trace's metadata file and survives a restart; it is deleted with the trace.


### GET /v1/traces/:id

`{ id, trace, fault, expected_length_m, expires_at }`. `expected_length_m` is the length the server keeps for the trace, or null ([above](#the-expected-length-the-server-keeps)). `trace` is the labeled view: hand-added events are in `trace.events`, labels are applied, and `trace.labels` lists them ([labels.md](labels.md)). `fault` is picked from that view.

### GET /v1/traces/:id/samples?max=4000

Min/max decimation of the display samples (dB) for plotting. `max` is 100 to 20000 bins (default 4000); bin `i` covers samples `[i * bin_samples, (i + 1) * bin_samples)`. `offset_m` is the display distance of sample 0, the same scale as the events' `x_m`: it is negative when a zero point was set on the OTDR (a user offset, most often the end of the launch cable: display 0 is then that point and the front panel sits at `offset_m`), and 0 otherwise. Sample `k` is at `offset_m + k * spacing_m`.

```json
{ "id": "...", "n": 15672, "spacing_m": 1.276, "offset_m": 0, "bin_samples": 4, "bin_m": 5.104, "min": [-31.2, ...], "max": [-30.9, ...] }
```

### DELETE /v1/traces/:id

`204`. Removes the trace from memory and, with `PERSIST_DIR`, from disk.

### DELETE /v1/me/traces

Deletes every trace the calling key or signed-in person keeps, an expired one not yet swept included, from memory, from `PERSIST_DIR` and, with `DATABASE_URL`, from the database with each file under `BLOB_DIR` that no other trace uses. Another key's or person's traces stay, the same file uploaded by them included. Scope `locate`; one `delete` audit record with the count.

```json
{ "deleted": 3 }
```

`0` when there was nothing to delete. The person or key row stays ([data-handling.md](data-handling.md#erase-a-person)).

### POST /v1/ask

Where is the fault along the fiber? Either multipart (`file`, optional `note`, `expected_length_m`, `launch_m`, `units`), which uploads first, or JSON:

```json
{ "trace_id": "baed132e5bc79f30", "note": "Customers down on Rt 186", "expected_length_m": 8000, "units": "ft", "deterministic_only": false }
```

- `expected_length_m`: how long the fiber should be, past the launch cable, in meters. Kept for the trace (null clears it); without it the answer uses the kept one, and with neither it cannot claim a break (see `outcome` below).
- `units`: `ft` or `m` for the words in the answer (default `DEFAULT_UNITS`).
- `deterministic_only: true`: skip the AI and return only the deterministic answer. It costs no model call and does not count against the ask limits, so the page uses it to re-read the wording in the other unit.

With `AI_PROVIDER=bedrock_mantle` or `anthropic` the agent runs (tools, then `report_finding`); otherwise the deterministic one-shot answers.

```json
{
  "answer": "Break: the light ends at 20,957 ft (3.97 mi) past the end of the launch cable (the OTDR reads 24,238 ft (4.59 mi), +/- 33.5 ft), 5,289 ft (1.00 mi) short of the expected length (26,247 ft (4.97 mi)), event sor-3. Verdict: FAIL: ... Next: ...",
  "outcome": "break",
  "headline": "Break: the light ends at 20,957 ft (3.97 mi) past the end of the launch cable (...), event sor-3.",
  "finding": {
    "trace_id": "baed132e5bc79f30", "event_id": "sor-3", "type": "end",
    "display_m": 7387.8, "past_launch_m": 6387.8, "launch_m": 1000, "plus_minus_m": 10.2,
    "loss_db": null, "refl_db": null, "confidence": "high", "outcome": "break", "headline": "...",
    "reaches_expected": false, "concern": null, "explanation": "...", "source": "deterministic"
  },
  "fault": { "event_id": "sor-3", "display_m": 7387.8, "past_launch_m": 6387.8, "report_finding_args": { "trace_id": "baed132e5bc79f30", "event_id": "sor-3" } },
  "nextSteps": [ "Look for the break at 20,959 ft (3.97 mi) past the end of the launch cable; if the fiber is whole there, on to 21,032 ft (3.98 mi) ...", "Shoot the fiber from the far end too: ..." ],
  "grade": { "pass": false, "profile": "TIA-568.3-E, outside plant (OS2) single-mode and multimode", "summary": "FAIL: ..." },
  "toolTrace": [ { "step": 1, "tool": "find_fault", "args": "{...}", "ok": true, "ms": 9, "summary": "..." } ],
  "model": null, "api": null, "usage": null,
  "deterministic": true, "fallback": false, "steps": 1, "invalidToolCalls": 0, "rejectedReports": 0,
  "latencyMs": 10, "warnings": [], "traceId": "baed132e5bc79f30"
}
```

What the numbers mean: `display_m` is the distance on the OTDR's display; `past_launch_m` is the distance past the end of the launch cable (the fiber under test starts there); `plus_minus_m` is the uncertainty (the pulse width or the sample spacing, whichever is larger). It is always the shot's own and never widened. For an end the trace cannot place closer than a stretch, the finding of `/v1/ask` adds `range_from_m` and `range_to_m` (display, the +/- included at each side); the MCP `find_fault` tool's finding adds `range_near_past_launch_m` and `range_far_past_launch_m` (past the launch cable, without the +/-) and, when the far side is set by the noise floor, `range_floor_past_launch_m`. The end is somewhere in that stretch (a break, or for a cannot-tell answer the far end of the light), which can be one-sided (the reflection's tail hides fiber after the end; the light is proven only to a point before it; or the place the answer names and where the independent analysis shows the light ending are more than half the +/- apart, when the confidence drops one step and `finding.warnings` names both; or, for an end not shown reaching the expected length, the trace is still over the noise floor past it, when `range_floor_past_launch_m` gives the first place past the end where the samples stand at the floor and the far side is a pulse width before it, since light from fiber shows on the trace for a pulse width past where it is). The fields are absent when the range is the plain +/-. The words and the fields measure differently: the words ("may run on as far as 645.4 m") give the position without the +/- and, when a launch cable was detected, past the end of the launch cable; `range_from_m` and `range_to_m` include the +/- at each side and sit on the OTDR's scale, launch cable included, so `range_to_m` is the words' number plus the +/- plus the launch cable. A cannot-tell answer carries the same fields and the far side in the same words, and so do the fiber CSV (on the end row), the fiber PDF and the cable batch. The words of a cannot-tell answer give the far side only: when `range_from_m` sits below the position less the +/-, that near side is in the fields but not in the words (a break's words give both sides). The MCP `find_fault` tool carries the range fields too, and for a cannot-tell answer its `why_this_event` ends with the far side in the same words ("The fiber may run on as far as ..."). A marker the samples show light reaching (its reflection, or light arriving at it) is where the trace shows the light, too: no range. JSON distances are always meters; the text follows `units`.

- `answer`, `headline`, `nextSteps` and `finding.explanation` are always built from tool output. The model's own words, unchecked and scrubbed of distances, losses, numbers and verdict words, and not shown at all when it repeats five words in a row of the file's own text, like the second opinion's text (`src/agent/model-text.ts`; event ids and wavelengths stay), are in `modelNote`, only when its pick was accepted cleanly; after a disagreement or a rejected report they are withheld (`modelNoteWithheld: true`).
- When the model's pick agrees, the answer, verdict, next steps and warnings are still the deterministic ones, and the model can only lower the confidence.
- `fallback: true` (with `fallbackReason`) means the returned finding is the deterministic one: the model did not finish with a valid `report_finding`, ran past the deadline (`AGENT_DEADLINE_MS`, default 90 s), was truncated twice, or disagreed.
- When the deterministic `find_fault` itself fails during the run (the trace was evicted, say), the model's pick is not an answer: `finding`, `fault` and `grade` are null, `nextSteps` is empty, `answer` and `headline` read `No finding: ...`, `fallback` is true and `warnings` say the pick was not used. The model's note is not returned.
- `toolTrace` lists the tool calls of the run. A failed call (`ok: false`) carries the registry's tool name (`unknown_tool` when the model named none of them), a fixed `error` code (`invalid_arguments`, `unknown_tool`, `trace_not_found`, `too_many_calls`, `repeated_call`, `report_unmatched`, and so on) and empty `args` and `summary`: never the validation message or any text the model chose. `args` of an accepted call keeps ids and numbers only; argument names the model invented are counted in `_omitted_keys`.
- **`finding` and `fault` can be `null` on a `200`.** Read `outcome` first, and check `finding` before reading a field of it. There are two cases:
  - `outcome: "no_event"`: the analysis found no event past the OTDR port, so there is no event and no distance to name. Read `headline` and `answer` for what the trace shows, `nextSteps` for what to do, `confidence` in the tool output (`low`), `grade` (`null`, or not a pass) and `continuity`, which is at the top level here (`cannot_tell`, or `reaches` when the light is shown to reach the expected length); in every other answer it is `finding.continuity`. It is no proof that the fiber is good. When the plot shows the end of the fiber, add an event there (`POST /v1/traces/:id/events`) and label it `end` (`POST /v1/traces/:id/labels`): the next answer rests on it. Give the expected length with it: without a length, a bad loss that is taken for the end can pass. Until 2.4.0 such a trace named the port itself, at a distance of 0.
  - `outcome: null`: the deterministic finding failed during the run (next point).
  The MCP tool `find_fault` answers the same trace with `outcome: "no_event"`, `finding: null`, `no_event_text`, `continuity`, `next_steps`, and `no_light_past_port: true` when no light is seen past the port. It has no `report_finding_args`: there is nothing to report.
- `disagreement: true` means the model finished with a different pick; it is returned only as `alternative`, behind the deterministic answer (confidence `low`).
- `finding.source` says which one you are reading (`deterministic` or `model`).
- `grade` is the pass / fail verdict of the fiber against the default limit profile (null when it could not be graded). It comes only from grading, or from the ends-short check when an expected length is given, never from the model.
- `outcome` (also on `finding.outcome`) says what kind of answer it is, and `headline` is the answer's first sentences (the outcome and where; no verdict, no next steps). Only `break` claims a break, so a healthy fiber is never reported as broken:

  | `outcome` | When | Headline starts |
  |---|---|---|
  | `break` | an expected length was given and the light ends short of it (not just fading into the noise) | `Break: the light ends at ...` |
  | `end_of_fiber` | the pick is the end of the light and no expected length was given (or the trace fades into the noise before it) | `Far end of the light at ... This is not proof of a break; enter the expected length to check for one.` With no expected length and the record ending before the trace reaches the noise floor (`end_of_record: true`): `The end of the fiber is not seen: the record ends at ..., before the trace reaches the noise floor. This is not proof of a break. Shoot again with a longer range (1.5 to 2 times the fiber length).` (Set at least twice the whole length, launch and receive cables included.) |
  | `reaches_expected` | the fiber reaches the expected length and the picked event is under its limits | `No break found: the fiber reaches its expected length ...` |
  | `event_of_concern` | the picked event's loss or reflectance is over its limit or within a small margin of it (loss 0.05 dB or 10 %, reflectance 1 dB): `Marginal event` when within the margin | `No break found ...` (when the fiber reaches its length), then `Event of concern, not a break` or `Marginal event, not a break` |
  | `marked_fault` | a person labeled the event as the fault | `Marked by hand as the fault: ...` |
  | `no_clear_fault` | no expected length, no end of the light, nothing near a limit | `No clear fault: ...` |
  | `no_event` | no event past the OTDR port was found: no splice, connector, break or end. `finding` and `fault` are `null` (see below) | `No event found: ...` |

  `finding.reaches_expected` is true or false when an expected length was given (null without one), and `finding.concern` names the check, value and limit for `event_of_concern`. When the grade does not hold that reading against the fiber, `finding.concern.not_held` says why in a few words (for example `not graded: it may be the open end of the fiber`), and the answer gives this instead of the limit. A position-only `alternative` (the model's pick could not be rebuilt at the caller's expected length) has `outcome: null`.
  A reaching answer whose far end lies past a splitter (one a person labeled) carries the warning "Past the splitter the shot sees every branch together, so it shows that a branch of this length is whole, not which one." The verdict, grade and confidence are as without it.
- Where the light ends decides `break` against `reaches_expected`, so two rules protect it. The ghost heuristic (`possible-ghost`: a reflection with no loss where a double bounce of strong reflections would fall) never flags the end of the light, and never takes an end out of the fault pick: an echo leaves the trace at the same level on both sides, while an end has backscatter before it and noise after it, so a break that happens to sit at a ghost position is still the break. Only a person's `ghost` label takes an end out of the pick. And when the trace ends cleanly in the noise well before the OTDR's end marker (more than 4 pulse widths or 50 m) and the samples show no light reaching the marker (no reflection 3 dB over the noise floor at it or at a table event between, no 3 dB end step at it, no light just before it), the end is where the light stops (a break); the marker stays in `events`, flagged `otdr-end-marker`, `past-light-end` and `beyond-end`. A far-end reflection past a PON splitter whose backscatter is under the noise keeps the marker. When the light only fades into the noise there, or the OTDR's table measured a loss where this trace's light ends (it saw light past it, as past a big splitter with an angled far end), one trace cannot tell: the marker stays, flagged `end-not-seen-on-trace`, the answer is not a break and does not reach (`end_of_fiber` when it names the end of the light), confidence is `low`, `grade` is `null`, and a warning says no light is seen past X, the table ends at Y, and the far end is not confirmed. A table with no end marker gets its event at the engine's end typed `end`. A record that ends before the trace comes down to the noise floor has its own rule: see the next point. A fiber the trace does not show reaching its expected length never reads PASS (`grade: null`) unless it is a break. Against the expected far end the code allows, as it always has: the records being a little off, 2 % of the expected length past the launch cable and at least 50 m; and what the pulse cannot resolve, 4 pulse widths (or 2 sample spacings). The fiber reaches when the light ends within the larger of the records allowance and the shot's +/- (one pulse width) of the expected end; a shortfall past that but inside the end tolerance (the larger of 2 % / 50 m and 4 pulse widths) is `cannot_tell`, worded with the numbers ("The light ends at 30.0 km, 3.0 km short of the expected length (33.0 km). A 10 us pulse cannot resolve the last 4.1 km ..."); past the end tolerance it is a break. A shortfall is always measured from where the trace shows the light ending, and the sentence names that end (and the event table's end beside it when they differ). A fiber that reaches only by the records allowance says so: "... the light ends at 4,938.1 m (+/- 10.2 m), 61.9 m short of it: inside the 100.0 m allowed for records that are a little off (2 % of the expected length, at least 50.0 m)." After a strong reflection the receiver takes time to recover, and the trace falls along a tail much steeper than any fiber (about 140 dB/km at 300 ns, 45 dB/km at 1 us, 15 dB/km at 3 us); a tail is not light reaching a marker on it, and the code reads it by slope, not by level. Reaching needs positive evidence: past the tail, a stretch at least one pulse width long, over the noise floor, that falls as fiber does on both its halves (a nominal slope for the wavelength, 0.35 dB/km at 1310 nm and 0.22 at 1550, multimode 2.5 at 850 and 0.8 at 1300, within 0.5 dB/km single-mode: a 20 us tail falls about 2.3 dB/km), not where a double bounce of the strong reflections falls, with the OTDR's table end past the reflection (a real receiver's slow tail can pass the slope test after a true end); the end of the light is then where that fiber ends (the reflection is flagged `light-continues`, the new end `end-after-tail`). A reading goes on through every reflection it reaches (a rise of the end step out of a tail or out of fiber-like light, or a flat top standing the end step over the backscatter before the first reflection), so a connector shortly before a break reads the break's tail too, and an end the analysis places on the connector moves to the break's rising edge (never its top, which would understate the shortfall by up to a pulse width). Where the two cannot be parted (one saturated top), the end stays at the first and the answer's +/- reaches the last. An end the analysis places in the noise after the trace has fallen to the floor, or on the bump of a double bounce of the reflections the reading reached, moves back to where the light is seen to end. Two reflections closer than the shot separates cannot be told apart by position, and the answer does not claim to: where an end has no reflection of its own at the foot of a fall from an unlisted reflection (a break merged with a connector just before it), or was placed past the fall it ends, the break can be anywhere back to that reflection's rise (`analysis.endFrom`); where a reflection's tail hides more than three pulse widths, it can be anywhere to the tail's end. The answer's +/- then covers that whole stretch, with the widened-range warning and one step less confidence, and reaching is measured from the earliest the end can be. The records allowance (`RECORDS_FRACTION`, `RECORDS_FLOOR_M` in `src/trace/continuity.ts`) and how close to the floor a hidden tail must come (`HIDDEN_TO_FLOOR_DB` in `src/trace/analyze.ts`) are one named constant each, for the owner's decision. The slope is never measured before the reflection, so an event a few pulse widths before it, or a reflection near the port, reads the same way. An end the analysis places under an earlier reflection's tail (an echo, or the tail's own foot) moves to that reflection (`under-reflection-tail` on the old end). A reflection at the end of the light always has a tail reading: when it cannot be read by slope, the tail is taken to run to where the trace first reaches the noise floor, the longest it can be, so a missing reading never lets a tail pass for light. A break needs the trace to reach the noise floor after the tail with no such stretch, and the expected end past the tail's end by more than the end tolerance. Between the two the fiber is hidden: `continuity` is `cannot_tell`, `grade` is `null`, `analysis.endTail` gives the reflection and the tail's end, a marker under the tail is flagged `under-reflection-tail`, and the answer says how much fiber the tail hides, computed from this trace: "The light ends at a reflection at 2,995.7 m (+/- 102.1 m), event eng-2, which hides the next 974.3 m of fiber under its receiver tail at a 1 us pulse, so this trace cannot show whether the fiber goes on to its expected length (3,715.0 m) or breaks there. Shoot a shorter pulse or from the far end." The tool output carries `hidden_from_past_launch_m`, `hidden_length_m` and `pulse_ns`. `finding.continuity` says which it is: `reaches`, `break`, or `cannot_tell` (the end of the light was found, the far end is not confirmed, and it is not a break either). `POST /v1/traces/:id/grade` takes the same `expected_length_m`: the result then carries `grade.continuity`, and `cannot_tell` is `notGraded: true`, `pass: false`, summary `NOT GRADED`, unless a check fails: a failing grade is never `notGraded`, it stays `pass: false` with `continuity: "cannot_tell"` and a reason starting "The far end is not confirmed". Without `expected_length_m` the grade uses the kept one. Why `pass: false` there and `pass: null` in a cable row: the grade reply's `pass` has been a boolean since before `notGraded` existed, and a client that does not know the new field must not read a not-graded fiber as a pass, so it is `false` with `notGraded: true` beside it; a cable row's `pass` was already `true`, `false` or `null` (no grade, as for a fiber that could not be graded), so a not-graded row is `null` there. Check `notGraded` (grade reply) or `null` (cable row), not `pass` alone. A marker before a clean end, with the backscatter going on past it at the same level, gives way to that end (`light-continues`). A table with no end marker and a loss listed where the light stops (a splitter), or a reflection out of the noise further on, does not make that point the end of the fiber: the far-end reflection reaches, otherwise it is `cannot_tell`. The allowance edge is proven for the receiver the file declares: when the real pulse is 10 to 20 % longer than declared, a broken fiber can still read reaches, or PASS, on the shapes the family `the edge of the allowance, a pulse longer than declared` names (3 us, a 3 dB -45 dB connector 1.5 pulse widths before a -30 dB break; 20 us, a 0.3 dB -20 dB connector 3 pulse widths before a -14.7 dB break), and this is open; the limit grows with the mismatch (a pulse 50 % longer reads 275 wrong, 207 of them PASS, against 551 and 275 at a95ff13).
- When the record ends before the trace comes down to the noise floor (a lit record: the range set shorter than the fiber, so the samples at the end of the record are still fiber, not noise), the light is seen to the end of the record and no further, and one trace cannot tell a break there from a fiber that goes on. The analysis decides it on the samples, not on the noise floor estimate (on such a record that is the trace's own last samples). A record is lit when all of these hold:
  - **The last stretch is not noise.** The last 4 pulse widths (32 to 256 samples) vary by 0.5 dB or less (the smaller of the standard deviation and the spread of the lower half, since a reflection only raises samples), and none is at the unit's display floor, unless the only samples at that level are the record's own last ones, as on fiber sampled finely.
  - **A reflection's tail, or a drop, in the last stretch is read around.** When the last stretch varies more than the trace's own noise and slope explain, the analysis looks back for a quiet stretch, over about 3 pulse widths plus 20 receiver recovery times, and reads the record only up to there. It does so only when the last samples are still on the trace (less than 0.5 dB under the quiet stretch) or their noise does not jump (below).
  - **No end has a floor after it.** No end on the trace has a step of 3 dB or more after it (from the level before it to the lowest after it, read on whatever record is left when the usual window does not fit, less the fiber's own fall only where the trace falls, so a flat floor past a real end keeps its whole step at a long pulse), unless light goes on past the step (below).
  - **The trace does not fall 3 dB or more and stay down**, unless light goes on past the fall (below). The level before a fall (the lowest over a whole reflection before it, its dead zone and recovery tail) must stand 3 dB over the record's last samples and over the highest level after it, beyond what the fiber itself falls over the gap past the fall's dead zone at the slope measured before it (at least the nominal slope for the wavelength and fiber type, at most the most a fiber falls). So a connector, a reflection or the range alias of a reflective far end is not a fall, and a multimode or 1310 nm fiber's own fall is not read as a drop.
  - **The noise does not jump and stay up to the end of the record.** This finds a floor that a drop of under 3 dB leads to, or that the trace fades into. A drop of s dB makes light 10^(s/5) times noisier; the noise jumps when it is over 0.03 dB and more than 3 times what the drop explains (counted up to 3 times, so 9 times the noise before it is always a jump).
  - **The trace still falls as fiber does.** Over its last stretch (half the record, at least 10 pulse widths and 250 m) and over the last quarter of that stretch it falls at least half a fiber's nominal slope, by more than three times the noise. A floor is flat, however smooth. A rise that stands out of the trace's other falls (more than three times the noise and five times their spread) is a gainer or a section of other fiber, so it is added back.

  Light goes on past a drop (a splitter, or a loss of 3 dB or more) when the noise after it does not jump and the trace after it still falls, no faster than fiber can. A flat stretch, or a noise jump, after the drop is a floor. A stretch too short to read (under 24 samples), or one that falls faster than fiber (a reflection's tail), is neither, and the drop then counts as an end.

  When all of these hold, the end of the light is the end of the record: an end at the edge of the record (within max(4 pulse widths, 50 m) of its last sample) is flagged `end-of-record` and `end-unconfirmed`; with no end, or only an OTDR end past the last sample (flagged `end-not-seen-on-trace`), the analysis adds one there (`eng-N`, `engine-only`); an end further back with the trace going on past it is flagged `light-continues` (and `otdr-end-marker` when it is the OTDR's), with a warning to check the end threshold on the unit. The trace's `endM` stays `null`, as for any trace whose end is not seen, so the cable batch's length, the comparisons (baseline, bidirectional, bend) and the span's far end read no end (the span ends at the end-of-record event, which says where the light is last seen), and the `.sor` export leaves that event out. The answer is `cannot_tell` with or without an expected length, and whether the record ends short of the expected length or past it (with no floor on the record nothing proves the light against one, so `lightProvenToM` is left out): `end_of_fiber`, confidence `low`, `grade` `null`, never `reaches_expected` and never a break, the tool output carries `end_of_record: true`, the headline names where the record ends ("The far end is not confirmed: the record ends at 2,999.0 m (+/- 10.2 m), event eng-2, before the trace reaches the noise floor, so this trace cannot show whether the fiber goes on to its expected length (10.000 km) or breaks before it. This is not proof of a break. Shoot again with a longer range."), the first next step is to shoot again with a longer range (the text says 1.5 to 2 times the fiber length; set at least twice the whole length, launch and receive cables included), the grade is `NOT GRADED`, a cable row is `unknown` with `far-end-not-confirmed`, and shot quality reports `end-not-found` instead of a signal-at-the-end finding. With no expected length the grade is `NOT GRADED` too, and the why says where the record ends instead of "The fiber ends at". A trace with no end placed by the analysis or the OTDR that falls 3 dB or more and stays down inside the last stretch of its record (too short to show a fiber's slope after the fall: 10 pulse widths, at least 1 km) gets an end at the fall (`eng-N`, `end-near-record-end`), so it never reads as reaching past the fall: a clean end when the usual end window fits and shows the 3 dB step, `end-unconfirmed` with a warning that names the fall when the window does not fit, and no end when the window fits without the step. An end the analysis or the OTDR placed is never moved or replaced. A trace that comes down to the noise floor before the end of its record is read as before.
- `finding.warnings` carries the analysis' end warnings when the answer rests on the end (the end was moved off the OTDR's marker, the pick is the end, or the OTDR's end and the trace's end fall on different sides of the expected length), and a possible-ghost warning when an event the ghost heuristic left out would otherwise be the pick (or, for `describe_event`, when the named event is a possible ghost). Those end warnings give the OTDR's readings, and say so when there is a launch cable.
- When the expected end lies past what the record shows, the tool output of `find_fault` says which case it is, and the answer is `cannot_tell`: `end_at_record_end: true` (the light is last seen near the end of the record), `no_end_found: true` (no end of the light on the trace), or `end_marker_past_record_m` (the OTDR put its end marker past its own last sample; meters past the launch cable). `record_end_past_launch_m` is where the record ends. In all three the thing to do is a longer range.
- What the samples say about an event at the OTDR's end marker is in its `flags`: `light-seen-past` (the trace goes on as fiber after it, so it is a connector on the fiber and is graded as one; `lossAcross` holds the loss read across it when the OTDR listed none) and `light-maybe-past` (the trace goes on, and it cannot be told whether that is fiber or the receiver recovering: it is not graded). The trace's `unlistedLoss` is the largest drop in the samples that no event explains, with its place, size and standard error; `unlistedReflection` is the strongest reflection in the samples that no event stands for (`xM`, `reflDb`, and `saturated: true` when it is stronger than it reads); `reflectionPastEndM` is the place of a reflection past the stated end that is no echo.
- `light_seen_to_past_launch_m` (in `finding`, and in the MCP `find_fault` tool's finding) is there only when the OTDR marked the end at a place this trace does not show light reaching: it is how far the trace shows light, in meters past the launch cable. The headline then says that the OTDR marks the end, and gives no plus or minus.
- `light_shown_to_past_launch_m` (in `finding`, and at the top level of the MCP `find_fault` tool's output) is there only when the fiber is taken to reach its expected length because of what looks like the last light, and of nothing better: it is where that is, in meters past the launch cable. It can also be the instrument recovering from a reflection, so every sentence then says "seems to reach". `reaches_expected`, the verdict and the confidence are what they are without it.
- Distance basis in the text: every distance in the headline, verdict, grade reasons, warnings and next steps is past the end of the launch cable (the end warnings above aside), and the OTDR's own reading is labeled (`the OTDR reads ...`, `from the OTDR port`). With no detected launch cable there is one plain number. The ends-short verdict reads, for example, `FAIL: the fiber ends at 11,775 ft past the end of the launch cable (the OTDR reads 12,268 ft), short of the expected length (26,247 ft past the end of the launch cable): no continuity (break).` JSON fields stay in meters under their existing names.
- Concurrency: at most `ASK_MAX_PER_KEY` asks per key (429 `too_many_asks`) and `ASK_MAX_CONCURRENT` in total (503 `busy`), both with `Retry-After`. A multipart ask that finds no free slot is refused at once, before its upload is read (the connection is closed). An ask takes its slot only after its request body (a multipart upload included) has arrived, so a slow upload holds none; the whole request must arrive within `REQUEST_TIMEOUT_MS` (default 300 s). An ask stops when the client disconnects. The AI second opinion shares these slots.

### POST /v1/traces/:id/review

The AI second opinion: advisory notes from a vision model on the trace pictures. Off unless the operator sets `REVIEW_ENABLED=true`, and only with `AI_PROVIDER=anthropic` (with Bedrock Mantle or `AI_PROVIDER=off` it answers 409 `review_unavailable`, and `/v1/status` reports `ai.review.available: false`). Scope `ask`; rate-limit cost 6. The model is `ANTHROPIC_REVIEW_MODEL` (default `claude-opus-5-6`; `/v1/ask` keeps `ANTHROPIC_MODEL`). It never runs by itself, never feeds `/v1/ask`, and never changes the fault, the verdict or the next steps.

Body (JSON, strict, at most 4 KB, all optional): `{ "units": "ft" | "m", "expected_length_m": 9000, "include_image": true }`. `expected_length_m` is context for the code's own answer only; `include_image` also returns the two pictures as base64 PNG.

```json
{
  "trace_id": "33495250ceeb2f70", "advisory": true, "title": "AI second opinion",
  "status": "ok", "model": "claude-opus-5-6", "units": "ft",
  "observations": [
    {
      "id": "ai-1", "kind": "suspicious_splice", "x_m": 4150, "from_m": 4139.8, "to_m": 4160.2,
      "near_event_id": "sor-4", "display": "approx. 13,615 ft",
      "severity": "check", "confidence": "medium",
      "check_next": "Shoot this fiber from the other end and compare the splice.",
      "rationale": "This splice step looks deeper in the zoomed picture than its marker suggests.",
      "measured": { "loss_db": 0.31, "method": "event table" }
    }
  ],
  "dropped": { "count": 1, "reasons": { "out_of_range": 1 } },
  "images": [ { "view": "overview", "w": 1536, "h": 768, "sha256": "..." }, { "view": "ends", "w": 1536, "h": 384, "sha256": "..." } ],
  "usage": { "input_tokens": 5210, "output_tokens": 640, "model_calls": 1 },
  "latency_ms": 9800
}
```

- `status`: `ok`; `nothing_found` (no observations, or every one was dropped); `declined` (the model refused); `invalid_output` (the answer could not be used, even after one repair turn, or the model twice stopped with `schema_enforcement_failed`).
- `warnings` (optional, present only when there is one): the code's words, never the model's. Today one sentence: the trace changed while the review was prepared (a label, an event, the expected length or the file), so the review is for the trace as it was when asked. A review whose trace is deleted, expires or is stored again before the pictures go out sends nothing and answers 404.
- `kind`: `unmarked_event`, `bend`, `ghost`, `launch_problem`, `receive_problem`, `gainer`, `noise_floor`, `dynamic_range`, `suspicious_splice`, `other`.
- The model only points: `x_m` is its reading off the meter axis, snapped by the code to the nearest event within the tolerance (`near_event_id`) or to a sample. The tolerance is the largest of 10 m, the pulse width, 0.5% of the distance and 3 overview pixels. `measured` is the code's: the event's loss, or a 5-point LSA loss on the samples. `display` is the code's text in the request's unit, marked "approx.".
- Validation: at most 8 observations; positions outside the data are dropped (`out_of_range`); two at the same spot become one (`duplicate`, the more severe kept); the rest past 8 are `over_cap`. In `check_next` and `rationale` every number with a distance or loss unit (digits or words, the unit possibly in brackets) becomes "[distance removed]" or "[value removed]", every other number becomes "[number removed]" (event ids such as sor-3, wavelengths such as 1550 nm, and "event 3" or "2 reflections" stay), a distance unit written out ("a few meters") is replaced, the verdict words (pass, fail, verdict, in / out of spec) are removed, any clause that says the fiber is fine ("is healthy", "fiber OK", "no problems", "criteria met") or names the job (ticket, crew, truck, dispatch, sign-off) is dropped whole, a text with nothing left is replaced by a fixed sentence, and text that copies five words in a row from the file's own text is replaced by a fixed sentence.
- Errors: 404 `trace_not_found` (also for another key's trace), 409 `review_unavailable`, 429 `too_many_asks` and 503 `busy` (the review shares the ask limits, `ASK_MAX_PER_KEY` and `ASK_MAX_CONCURRENT`), 502 `review_failed`, 504 `review_timeout` (`REVIEW_DEADLINE_MS`, default 60 s). It stops when the client disconnects.
- Audit: action `review` with the trace, its sha256, the count, the kinds and the status; no model text.

### GET /v1/traces/:id/plot.png?view=overview|ends

The picture the AI second opinion sees, drawn by the code (deterministic, no model). Scope `read`; cost 2. `view=overview` (default, 1536 x 768): the whole trace trimmed a little past the end, dB grid, distance ticks in meters, OTDR events as blue triangles, engine events as red diamonds, hand-added events as green squares, the fault as a heavy orange line, each marker with its event id. `view=ends` (1536 x 384): the launch end (the first 5% of the overview) and the far end, zoomed. No text from the file is drawn. Optional `expected_length_m` (for the fault line). The `x-image-sha256` header matches `images[].sha256` in the review.

### GET /openapi.json

OpenAPI 3.1 for every route on this page, the workbench included.

### POST /mcp

MCP Streamable HTTP, stateless, JSON responses (`GET` and `DELETE` return 405). Same API keys (scope `locate`). One JSON-RPC message per request: batches are refused (400). Tools: `find_fault`, `describe_event`, `analyze_trace`, the read-only workbench tools `grade_trace`, `trace_quality`, `measure_trace`, `compare_traces` and `cable_summary`, and `trace_plot` (the picture as MCP image content, `view` overview or ends; deterministic). Each takes an optional `units` (`ft` or `m`). `analyze_trace.file_path` is offered only over stdio, never here. No tool changes labels or hand-added events.

```sh
claude mcp add --transport http backscatter https://bsx.example.net/mcp --header "Authorization: Bearer $KEY"
```

## The OTDR workbench

What a tech does with a trace beyond "where is the fault": say what events are, add the ones the table missed, measure at cursors, grade the fiber, compare shots, summarize a cable, and hand over the files. Every route works on the caller's own stored traces, through the labeled view (the engine's analysis, the hand-added events, the labels). All of it is deterministic: no route here calls a model. Distances are display meters at the IOR set on the unit.

In the examples, `$ID` is a trace id from `POST /v1/traces`.

### POST /v1/traces/:id/labels

Scope `locate`, audited as `label`. Say what one event is, or clear its label ([labels.md](labels.md)).

```json
{ "event_id": "sor-3", "role": "patch" }
```

`role`: `launch`, `patch`, `splice`, `splitter`, `bend`, `fault`, `end`, `ghost`, or `null` to clear it. `event_id` is any event id on the trace, including hand-added ones (`man-1`). One launch, one far end and one fault per trace: setting one moves it from the event that had it.

`200`: `{ id, trace, fault, labels }`, with `labels: [{ eventId, role, engineType, xM }]` (`engineType` is what the engine had called it). The measured values never change.

Errors: `invalid_label` (400) when the event is not on the trace, is the OTDR front panel, or the labels contradict each other (the launch after the far end, the fault before the launch or past the far end); the message says which. A role outside the list is `invalid_request` (400).

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"event_id":"sor-3","role":"patch"}' http://127.0.0.1:8080/v1/traces/$ID/labels | jq .labels
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"event_id":"sor-3","role":null}' http://127.0.0.1:8080/v1/traces/$ID/labels | jq .labels
```

### DELETE /v1/traces/:id/labels

Scope `locate`, audited as `label` with role `cleared-all`. Clears every label: the engine's reading applies again. `200`: `{ id, trace, fault, labels: [] }`.

### POST /v1/traces/:id/events

Scope `locate`, audited as `event_add`. Add an event at a cursor. It is measured from the samples (5-point LSA loss, reflectance, attenuation before it; [measurements.md](measurements.md#a-hand-added-event)) and stored with the trace.

```json
{ "x_m": 5000 }
```

`201`:

```json
{
  "id": "1789da07bf0b7cdb", "trace": { "...": "the labeled view, with the new event" }, "fault": { "...": "..." }, "labels": [],
  "event": { "id": "man-1", "source": "manual", "index": 1, "xM": 5000.3, "type": "nonreflective", "lossDb": 0.081, "reflDb": null, "saturated": false, "attBeforeDbPerKm": 0.19, "flags": ["user-marked", "manual"] },
  "steps": [ { "step": "loss: left window n..N", "value": 40, "unit": "samples", "note": "..." } ],
  "warnings": []
}
```

Ids are `man-1`, `man-2`, ... The type is `reflective` or `nonreflective`; label the event for anything else. A warning says when an event is already at about that distance (label that one instead; the last connector in front of a receive cable is the exception, see [the grade](#post-v1tracesidgrade)).

Errors: `invalid_request` (400) for a cursor off the trace; `too_many_events` (400) past 100 hand-added events on one trace; `trace_changed` (409) when the trace changed three times while the event was being measured (the measurement runs in a measure worker first, then the event is written only if the trace is still the one measured; nothing was written: add it again); and the measure pool's refusals (`measure_busy` 503, `too_many_measurements` 429, `rate_limited` 429) and `measure_timeout` (422), as for `/measure`.

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"x_m":5000}' http://127.0.0.1:8080/v1/traces/$ID/events | jq .event
```

### DELETE /v1/traces/:id/events/:eventId

Scope `locate`, audited as `event_remove`. Removes a hand-added event (`man-N`) and its label. `200`: `{ id, trace, fault, labels }`.

Errors: an id that is not `man-N` is `invalid_request` (400): events from the file or the engine are not removed, label them `ghost` instead. `event_not_found` (404) when the trace has no such hand-added event.

```sh
curl -s -X DELETE -H "Authorization: Bearer $KEY" http://127.0.0.1:8080/v1/traces/$ID/events/man-1 | jq .labels
```

### POST /v1/traces/:id/measure

Scope `read`. Cursor measurements on the trace samples. Nothing is stored. Methods and their sources: [measurements.md](measurements.md).

Send one measurement (`{ "tool": "section", "a_m": 1200, "b_m": 5000 }`), or up to 8 in one call (`{ "tools": [ {...}, {...} ] }`, a whole cursor readout for one rate-limit token). The batch answers `{ trace_id, results: [...] }` in the same order; a measurement that cannot be made is `{ tool, error: { code, message } }` in its place, not a failed call.

| `tool` | Needs | Returns (besides `steps`, `warnings`) |
|---|---|---|
| `level` | `x_m` | `levelDb`, `lsaLevelDb`, `lsaSeDb`, `inNoise` |
| `two_point` | `a_m`, `b_m` | `lossDb`, `lossLsaDb`, `lossSeDb`, `distanceM`, `dbPerKm`, `eventsBetween` |
| `section` | `a_m`, `b_m`, optional `allow_events` | `attenuationDbPerKm` (LSA), `lossDb`, `seDbPerKm`, `refused`, `spike`, `step` |
| `splice` | `x_m`, optional `left: [n, N]`, `right: [F, f]` | `lossDb` (5-point LSA), `lossSeDb`, `left`, `right`, `fourPointLossDb`, `twoPointLossDb`, `reason` |
| `reflectance` | `x_m`, optional `left`, `right` | `reflDb`, `reflSeDb`, `saturated`, `bound`, `heightDb`, `reason` |
| `orl` | `a_m`, `b_m` | `orlDb`, `bound`, `reason` |
| `event` | `x_m`, optional `left`, `right` | what adding an event there would measure: `type`, `lossDb`, `reflDb`, `attBeforeDbPerKm`, `flags`, and its three parts (`splice`, `reflectance`, `section`) |

`200`: `{ trace_id, tool, ...result }`. A value that cannot be measured is `null` with the reason (`reason` or `refused`). Errors: `invalid_request` (400) for a missing cursor or one off the trace. The measurements run in measure worker threads, one tool per job, apart from the analysis workers: `422 measure_timeout` when a tool takes longer than 7 s (the worker is replaced), `422 measure_failed` when the worker stops on the trace; in a batch either is that tool's entry (`{ tool, error: { code, message } }`) and the other tools answer as usual. `429 too_many_measurements` when this key already has 20 tools (`5 x ANALYZE_PER_KEY`, at least 8) running or waiting, `429 rate_limited` when the key's measurement work budget is spent, `503 measure_busy` when the queue is full (these carry `Retry-After`): these fail the whole request, batch included, and a request's tools are queued all or none. A tool that has not started when the request has waited its deadline (7 s x ceil(queue / workers), 168 s by default) answers `measure_busy` as its entry, with the others' results; so no measurement request lasts longer than 175 s.

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"tool":"section","a_m":1200,"b_m":2800}' http://127.0.0.1:8080/v1/traces/$ID/measure | jq '{attenuationDbPerKm, seDbPerKm}'
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"tool":"splice","x_m":3000}' http://127.0.0.1:8080/v1/traces/$ID/measure | jq '{lossDb, lossSeDb}'
```

### POST /v1/traces/:id/grade

Scope `read`. Define the span (launch and receive cables) and grade the fiber against a limit profile, with the shot-quality findings ([pass-fail.md](pass-fail.md)). All fields optional; an empty body grades against the default profile with the labeled or detected launch.

```json
{
  "profile": "tia-568.3-e-osp",
  "launch_end": "sor-2", "receive_start": "man-1",
  "wavelength_nm": 1550, "connector_kind": "upc", "connector_kind_by_event": { "sor-3": "apc" },
  "reference_grade_cords": false, "budget_counts": { "connectors": 4, "splices": 12, "splitters": 0 },
  "group_index": 1.4682
}
```

**With a receive cable, do not send a typed place.** `receive_start` as a number, or the length of the cable (`receive_cable_m`), can miss a bad last connector in 2.4.2, and the fiber then reads PASS. Only with a receive cable of at least 8 pulse widths, better 10, and only together, two steps let the program grade that connector: the far end of the cable labeled `end`, and an event of your own at the connector as `receive_start`. Here the connector is at 5,000 m, and `eng-4` is the event at the far end of the cable:

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"event_id":"eng-4","role":"end"}' http://127.0.0.1:8080/v1/traces/$ID/labels | jq .labels
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"x_m":5000}' http://127.0.0.1:8080/v1/traces/$ID/events | jq .event.id
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"receive_start":"man-1"}' http://127.0.0.1:8080/v1/traces/$ID/grade | jq '{summary: .grade.summary, end: .span.end}'
```

Take the id for `receive_start` from the reply of the second call: it is `man-2` when you had to add the event at the far end first. A PASS says something about the last connector only when all the checks in [pass-fail.md](pass-fail.md#known-limits) hold ("A bad last connector in front of a receive cable"), first of all `span.end.eventId` with your event and `span.end.cable: true`. `POST /v1/ask` does not know the receive cable: with one, take the verdict and the place from this route.

`launch_end` and `receive_start` are an event id or a display distance. `profile` is an id from `GET /v1/profiles` or a job profile object ([pass-fail.md](pass-fail.md#a-jobs-own-profile)). `group_index` is the cable's true group index at this wavelength, from its spec sheet; it sets the fiber length and the IOR check in the shot-quality findings.

`200`, for the APC connector example in [labels.md](labels.md#example-an-apc-connector) before it is labeled (an empty body):

```json
{
  "trace_id": "1789da07bf0b7cdb",
  "profile": { "id": "tia-568.3-e-osp", "name": "TIA-568.3-E, outside plant (OS2) single-mode and multimode" },
  "span": { "start": { "xM": 1000.2, "eventId": "sor-2", "source": "engine", "cable": true, "note": "..." }, "end": { "...": "..." }, "lengthM": 7000.1, "loss": { "levelDb": 2.16, "sumDb": 2.17, "...": "..." }, "sections": [], "steps": [], "warnings": [] },
  "grade": {
    "pass": false, "summary": "FAIL: 1 of 9 checks fail against ... at 1550 nm: event loss at 3,000 m 0.45 dB (limit 0.30).",
    "reasons": ["..."], "notes": ["..."], "checks": [ { "name": "event loss", "value": 0.45, "limit": 0.3, "unit": "dB", "pass": false, "why": "...", "eventId": "sor-3", "xM": 3000.1 } ],
    "events": [ { "eventId": "sor-3", "xM": 3000.1, "role": null, "type": "nonreflective", "position": "inside", "gradedAs": "splice", "checks": [] } ],
    "budget": { "limitDb": 4.15, "lossDb": 2.16, "connectors": 1, "splices": 2, "splitters": 0, "steps": [] }
  },
  "quality": { "worst": "info", "findings": [ { "code": "single-wavelength", "severity": "info", "message": "...", "suggestion": "..." } ] }
}
```

`pass` on a check is `true`, `false`, or `null` (not graded, `why` says why). A `null` check that reads over its limit says why it is not a fail: `tooNoisy: true` (over by less than twice the noise of the reading) or `onTail: true` (on a stretch that can be the receiver recovering from a strong reflection). `notGraded: true` on the grade comes with `pass: false`: test `notGraded` before you read `pass: false` as a bad fiber. The first of `reasons` says why, and names the place to look at when there is one ([pass-fail.md](pass-fail.md#when-a-fiber-is-not-graded)). Errors: `invalid_profile` (400, one line per problem in the profile), `span_invalid` (422: a span end not on the trace, the end before the start, an implausible group index).

`span` is `null` when no stretch of fiber to grade was found on the trace: no end of the fiber and no event after the OTDR port, or the end of the launch cable as the last event. The grade is then `notGraded: true` with `pass: false`, and `reasons[0]` says why and what to do (when the plot shows where the fiber ends, add an event there with `POST /v1/traces/:id/events` and label it `end`). Give the expected length with it: without a length, a bad loss that is taken for the end can pass. A fiber the trace shows to break short of its expected length is still a FAIL. `span_invalid` is only for cable settings in the request that do not fit the trace. The MCP tool `grade_trace` gives `span: null` and `not_graded: true` in the same cases.

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:8080/v1/traces/$ID/grade | jq '.grade.summary'
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"profile":"iso-iec-14763-3-os2","connector_kind":"apc"}' http://127.0.0.1:8080/v1/traces/$ID/grade | jq '.grade.reasons'
```

### GET /v1/traces/:id/quality?expected_length_m=&other_wavelengths_nm=

Scope `read`. Shot-quality findings alone: pulse vs event spacing, launch and receive cables vs dead zones, range, averaging, signal at the far end, IOR vs the cable, wavelength vs fiber type ([pass-fail.md](pass-fail.md#shot-quality)). `other_wavelengths_nm`: the other wavelengths shot on this fiber, comma separated (`1550,1625`).

`200`: `{ trace_id, worst, findings: [{ code, severity, message, value?, unit?, suggestion, source?, eventIds? }] }`, worst first. `worst` is `fail`, `warn`, `info` or `ok`.

```sh
curl -s -H "Authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/traces/$ID/quality?other_wavelengths_nm=1550" | jq '.findings[] | {code, severity}'
```

### GET /v1/profiles

Scope `read`. `{ "default": "tia-568.3-e-osp", "profiles": [{ id, name, description }] }`. The values and their citations are in `src/span/profiles.ts` and [pass-fail.md](pass-fail.md#limit-profiles).

### POST /v1/compare

Scope `read`, 2 rate-limit tokens. Two traces of the same fiber ([multi-trace.md](multi-trace.md)).

```json
{ "kind": "bidirectional", "a": "1789da07bf0b7cdb", "b": "2a41c0e9d3b7f615" }
```

| `kind` | `a` | `b` | `result` |
|---|---|---|---|
| `bidirectional` | the shot from the A end | the shot from the B end | the two-way average per event, both lengths (`bidirectional`) |
| `wavelengths` | either wavelength | the other | the bend check (`bendCheck`); the response also names `short` and `long` |
| `baseline` | the baseline (acceptance or last good shot) | today's shot | what changed, ranked; `topChange` is the likely fault (`compareBaseline`) |

`200`: `{ kind, a, b, result }`. For `bidirectional`, the two shots must be one fiber: when their lengths differ too much the answer is `422 not_same_fiber` ("These traces are not the same fiber: their lengths differ by ..."), because pairing events across two different fibers would be meaningless. Other errors: `invalid_request` (400) for the same trace twice, or two traces at the same wavelength for `wavelengths`; `trace_not_found` (404).

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"kind\":\"wavelengths\",\"a\":\"$ID1310\",\"b\":\"$ID1550\"}" http://127.0.0.1:8080/v1/compare | jq '.result.likely'
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"kind\":\"baseline\",\"a\":\"$BASE\",\"b\":\"$ID\"}" http://127.0.0.1:8080/v1/compare | jq '.result.topChange'
```

### POST /v1/cable

Scope `read`, 4 rate-limit tokens. Many fibers of one cable: a row per fiber graded against the profile, clusters where several fibers break or lose light at the same distance (a cut or damage), and outliers ([multi-trace.md](multi-trace.md#whole-cable-batch-cablets)).

```json
{ "trace_ids": ["1789da07bf0b7cdb", "2a41c0e9d3b7f615", "..."], "expected_length_m": 8000, "profile": "tia-568.3-e-osp" }
```

`trace_ids`: 2 to 432, duplicates dropped. `expected_length_m`: the fiber length from the fiber start (launch cable excluded); kept for each fiber (null clears them), and without it each fiber is graded at its own kept length. Each grade carries `continuity` when an expected length was used; a fiber whose checks fail stays FAIL when its far end is not confirmed (never `notGraded`), and says so in its reasons. `profile`: an id or a job profile object. The count, the profile and every id are checked before any length is kept, so a refused batch (`400`, `404`) changes nothing. The batch is worked out in an analysis worker thread under the same limits as one file's analysis: `ANALYZE_TIMEOUT_MS` (default 10 s; past it `422 cable_timeout`, so send fewer traces at once), `ANALYZE_PER_KEY` and the queue (`429 too_many_analyses`, `503 analyzer_busy`). The cable files and the MCP `cable_summary` tool run the same work in the same place. 432 fibers of 30 events took 1.6 s, of 200 events 9.7 s (a laptop).

`200`:

```json
{
  "summary": { "traces": 24, "fibers": 24, "cableIds": ["F2"], "wavelengthsNm": [1550], "expected": { "lengthM": 8000, "how": "given", "toleranceM": 160 },
               "rows": [ { "traceId": "...", "fiberId": "001", "lengthM": 7998.4, "totalLossDb": 2.21, "status": "reaches-end", "worstEvent": { "...": "..." } } ],
               "clusters": [ { "kind": "cut", "fiberM": 5230.5, "fiberCount": 6, "fibers": [], "note": "..." } ], "outliers": [], "warnings": [], "steps": [] },
  "grades": { "1789da07bf0b7cdb": { "pass": true, "summary": "PASS: ...", "reasons": ["..."] }, "2a41c0e9d3b7f615": { "error": "..." } }
}
```

A bad profile is `400 invalid_profile`. A fiber that ends short of the others is graded FAIL (no continuity to the far end), whatever its events grade as. A fiber the trace does not show reaching its end has the status `unknown` with the flag `far-end-not-confirmed` and `pass: null`: it is neither a good nor a bad fiber, and it does not set the length of the batch. `lightToM` in a row is there when its length is only the OTDR's end marker: how far that trace shows light. A fiber that cannot be graded carries `{ error }` in `grades`. Cluster distances (`fiberM`) count from the start of the fiber, launch cable not included, like `lengthM` in a row (from the OTDR port, or from the zero point set on the OTDR, when no launch cable is entered, labeled or detected); `startM`, `endM`, `rangeFromM`, `rangeToM` and the worst event's `xM` are OTDR readings. The text follows `units`.

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"trace_ids\":[\"$ID1\",\"$ID2\",\"$ID3\"],\"expected_length_m\":8000}" http://127.0.0.1:8080/v1/cable | jq '.summary.clusters'
```

### Reports and exports

Scope `read`, audited as `export` (with the format). Formats, contents, file names and the `.sor` export: [reports.md](reports.md).

| Method | Path | File |
|---|---|---|
| GET | `/v1/traces/:id/report.pdf` | fiber report (2 rate-limit tokens) |
| GET | `/v1/traces/:id/events.csv` | the event table with pass / fail |
| GET | `/v1/traces/:id/labeled.sor` | the `.sor` with the labeled and hand-added event table, same samples and settings |
| POST | `/v1/cable/report.pdf` | cable report (4 tokens) |
| POST | `/v1/cable/report.csv` | the cable summary table (4 tokens) |

Fiber files take query parameters, all optional: `profile` (an id), `launch_end`, `receive_start`, `receive_cable_m`, `connector_kind`, `expected_length_m` (meters past the launch cable, 1 to 400000, the same as `/v1/ask`: the PDF and CSV then use the same deterministic finding and grade as the answer, so a fiber that ends short of it reads as a break, with the FAIL verdict "no continuity" and the end event marked FAULT; without it the report uses the length the server keeps for the trace, and with neither grades the events only; a FAIL whose far end is not confirmed says so beside it: in the PDF's verdict and notes, and in the CSV as a not graded `far end not confirmed` check on the end row; the cable files start that fiber's reasons with "Far end not confirmed"), `title`, `company`, `tech` (default: the signed-in user), and `bom=1` (CSV: a UTF-8 byte order mark for Excel). The cable files take the `POST /v1/cable` body plus `job: { title, company, tech, date }` and `bom`. The CSV distance columns (`distance_ft` / `distance_m`) are on the OTDR scale, from the OTDR port (or from the zero point set on the OTDR); `distance_past_launch_ft` / `_m` is the same distance past the end of the launch cable and is empty when no launch cable was detected; after it, `range_from_*` and `range_to_*` give the stretch of a break the trace cannot place closer (the end row only) (columns are only ever appended). Responses are attachments (`Content-Disposition: attachment`, `Cache-Control: no-store`). An unknown profile on a fiber file is `invalid_profile` (400).

```sh
curl -s -OJ -H "Authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/traces/$ID/report.pdf?tech=A.%20Tech"
curl -s -OJ -H "Authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/traces/$ID/labeled.sor"
curl -s -OJ -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"trace_ids\":[\"$ID1\",\"$ID2\"]}" http://127.0.0.1:8080/v1/cable/report.csv
```

### Workbench tools on MCP

The same functions, read-only, for MCP clients (not the agent). They grade and read what is stored; none of them changes labels or hand-added events.

| Tool | Arguments | REST equivalent |
|---|---|---|
| `grade_trace` | `trace_id`, `profile?` (id), `launch_end?`, `receive_start?`, `connector_kind?` | `POST /v1/traces/:id/grade` |
| `trace_quality` | `trace_id`, `expected_length_m?` | `GET /v1/traces/:id/quality` |
| `measure_trace` | `trace_id`, `tool`, `x_m?`, `a_m?`, `b_m?` (default windows only) | `POST /v1/traces/:id/measure` |
| `compare_traces` | `kind`, `a`, `b` | `POST /v1/compare` |
| `cable_summary` | `trace_ids`, `expected_length_m?`, `profile?` (id) | `POST /v1/cable` |

Outputs are compact, with a one-line `summary` built from numbers and ids. File text stays in `untrusted_file_text` (`cable_summary` puts the fiber ids there).

## Administrators

Everything under `/v1/admin` needs the `admin` scope: a key given `:admin` in `API_KEYS`, or a signed-in person named in `AUTH_ADMINS` or holding `AUTH_ADMIN_ROLE` ([auth.md](auth.md#roles)). Anyone else gets `403 forbidden`. The routes read the database: without `DATABASE_URL` they answer `409 database_required`. In the no-key modes (`AUTH_MODE=local` and `lan`) nobody holds the scope; read the same numbers with `bsx stats` ([configuration.md](configuration.md#usage-statistics-from-the-command-line)). The people routes have no command-line form: the no-key modes have one shared owner, not people.

The statistics are counts from the daily rollup ([data-handling.md](data-handling.md#usage-statistics)): fixed words and numbers, never file text, file names, cable or fiber ids, locations, notes, trace ids, distances, IP addresses or keys. Days are UTC dates. A window is at most `STATS_DAILY_DAYS` days (730 by default); a bad date, a window the wrong way round or a longer one is `400 invalid_request`, and so is an option not listed here.

### GET /v1/admin/stats/usage?from=&to=&group=day&by=org

`from` and `to` are `YYYY-MM-DD`, both included (default: the 30 days up to today). `group` is `day`, `week` (a week starts on Monday) or `month`. `by` is `org` (the organization's totals) or `person` (per person or key as well; only with `STATS_PER_PERSON=true`, else `409 per_person_stats_off`).

```json
{
  "from": "2026-12-01", "to": "2026-12-15", "group": "day", "by": "org",
  "rows": [
    { "period": "2026-12-15", "uploads": 41, "asks": 17, "ai_calls": 9, "reviews": 2, "exports": 12, "grades": 30, "mcp_calls": 4, "failed": 3, "refused": 6 }
  ]
}
```

One row per period that has any count. `uploads`, `asks`, `reviews`, `exports`, `grades` and `mcp_calls` count requests that worked (an export is a report, CSV, labeled `.sor` or picture, from REST or MCP; `mcp_calls` are MCP tool calls). `ai_calls` counts asks and second opinions that called the AI service, whether or not they worked. `failed` counts counted requests that ended in an error (a bad file, another key's trace, a timeout), and `refused` the requests turned away before they ran (no key or sign-in, a missing scope, too many requests, a turned-off account). `refused` is a lower bound: a refusal is counted only when the audit log writes its record, at most one per client address and reason a minute and at most 20 a minute per instance ([operations.md](operations.md), Refusals). Reads (the trace list, a trace, its samples) are not counted.

With `by=person` each row also has `person`: `{ "id", "kind" ("person" or "key"), "key_id", "email", "name", "status" }`, the principal's row in the database (the email and name are what the sign-in service stated; a key has none). `person` is `null` for the counts that name nobody: refusals before anyone was admitted, and events written while `STATS_PER_PERSON` was off.

### GET /v1/admin/stats/outcomes?from=&to=&by=wavelength

The answers the service gave, per wavelength (`by=wavelength`, the default) or per pulse width (`by=pulse`), snapped to the standard OTDR values (850, 1300, 1310, 1383, 1410, 1490, 1550, 1625, 1650 nm; 3 ns to 20 us). `from` and `to` as above.

```json
{ "from": "2026-11-16", "to": "2026-12-15", "by": "wavelength",
  "rows": [ { "wavelength_nm": 1550, "break": 6, "reaches": 22, "cannot_tell": 3, "pass": 25, "fail": 4, "not_graded": 1 } ] }
```

`break`, `reaches` and `cannot_tell` are the continuity of `/v1/ask` answers (deterministic or AI); `pass`, `fail` and `not_graded` are grades (`POST /v1/traces/:id/grade`). A trace whose wavelength or pulse width is not near a standard value is counted under `null`.

### GET /v1/admin/people?limit=1000&status=

The people and API keys that have used the service in this organization, newest first: at most `limit` rows (1 to 10000, default 1000), only those with `status` (`active`, `disabled` or `erased`) when it is given. Audited as `people_list` with the count.

```json
{
  "people": [
    { "id": "0b7c2d4e-1f2a-4b3c-8d9e-0123456789ab", "kind": "person",
      "issuer": "https://login.microsoftonline.com/<tenant>/v2.0", "subject": "<the account's id at the sign-in service>",
      "key_id": null, "email": "tech@example.net", "name": "A. Tech", "role": "member", "role_source": "default",
      "status": "active", "last_seen_day": "2026-12-15", "created_at": "2026-12-01T14:03:11.402Z" }
  ],
  "count": 1,
  "totals": { "active": 1, "disabled": 0, "erased": 0 }
}
```

`kind` is `person` (signed in through the gate), `key` (an API key: `key_id` is its id, `k` and 10 hex characters, never the key) or `local` (the no-key modes' shared owner). `issuer` and `subject` are the pair `AUTH_ADMINS` names (`issuer|subject`), so an administrator can name another one from here. `email` and `name` are what the sign-in service stated; `role` is the one worked out on the account's last request (it grants nothing by itself). An erased account shows `status: "erased"` with no issuer, subject, email, name or day. No trace, file, file name or count is in this list.

### PATCH /v1/admin/people/{id}

Body `{ "status": "disabled" }` turns the account off: every request it makes is refused with `403 account_disabled` from the next one on, whatever token or key it carries, and an upload already under way stores nothing. `{ "status": "active" }` lets it in again. Nothing is deleted. Answers `{ "person": { ... } }` (as in the list). Audited as `person_status` with the account's id and the status given (`status: "unchanged"` when it already had it).

### POST /v1/admin/people/{id}/erase

Erases the account (no body): refused for good (`erased`: no `PATCH` turns it back); its email, name and last day seen cleared; every trace it kept and every file under `BLOB_DIR` only it used deleted; its raw usage events deleted (with `STATS_PER_PERSON=true`; the daily counts stay under its id alone). The row stays with the sign-in's issuer and subject (or the key's id) and nothing else, so the same sign-in is refused and is not recorded again as someone new. Audited as `erase` with the account's id and the number of traces.

```json
{ "person": { "id": "0b7c2d4e-...", "kind": "person", "status": "erased", "email": null, "name": null, "issuer": null, "subject": null, "...": "..." },
  "deleted": { "traces": 12, "files": 9, "usage_events": 340 } }
```

Running it again on an erased account finishes an erase that stopped half way (the database or the disk failed) and answers the counts it deleted, `0` when there was nothing left.

Refusals of both routes: `400 invalid_person_id` (not a lower-case UUID), `404 person_not_found` (no such account in this organization; another organization's id answers the same), `409 cannot_change_self` (your own account: another administrator can), `409 no_key_owner` (the no-key modes' shared owner is not one person), and for `PATCH` `409 person_erased` (an erased account stays erased) and `400 invalid_request` (a status other than `active` or `disabled`).
