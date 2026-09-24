# REST API

Base URL: wherever the service listens (default `http://127.0.0.1:8080`). The OpenAPI 3.1 document is at `GET /openapi.json` (generated from the same zod schemas that validate requests).

## Conventions

- **Auth**: `Authorization: Bearer <key>` or `X-API-Key: <key>` on every route except `GET /healthz` and `GET /` (the page shell). Missing or wrong key: `401 unauthorized`. Behind a sign-in gate (`AUTH_MODE=proxy`) the gate's signed token is the credential, and API keys, when configured, still work for scripts; with `AUTH_MODE=local` no key is needed from this computer. See [auth.md](auth.md).
- **Scopes**: `API_KEYS=key:read+locate` limits a key. `read`: status, routes, own traces and samples, OpenAPI, `POST /v1/routes/find`, Drive listing. `locate`: `POST /v1/traces`, `/v1/drive/import`, `/v1/locate`, `/v1/locate-fault`, `DELETE /v1/traces/:id`, `/mcp`. `ask`: `/v1/ask`. A key without a suffix has all three; a missing scope is `403 forbidden`. `/v1/status` shows the scopes of the calling key.
- **Audit**: uploads, locates, asks, deletes and MCP locate calls are recorded as JSON lines (`AUDIT_LOG`): key id, trace sha256, route, span, deterministic or model. No file text.
- **Errors**: always JSON, always this shape, with the request id to quote:

  ```json
  { "error": { "code": "trace_not_found", "message": "No trace 0123456789abcdef. Traces expire after 60 minutes; upload the file again.", "request_id": "5f0c..." } }
  ```

  Validation errors add `issues: [{ path, message }]`.
- **Request ids**: every response has `X-Request-Id`. Send your own (`X-Request-Id`, 8 to 64 of `A-Za-z0-9._:-`) to correlate logs.
- **Rate limit**: per key token bucket (`RATE_LIMIT_PER_MIN`, `RATE_LIMIT_BURST`); `429 rate_limited` with `Retry-After`. Uploads cost 2 tokens, `/v1/ask` costs 5.
- **Units**: meters for OTDR distances (display distance with the IOR set on the unit), feet for plant distances, dB for loss, negative dB for reflectance.
- **Traces** are scoped to the API key that uploaded them and expire `TRACE_TTL_MIN` minutes after upload.

Common error codes: `invalid_request`, `invalid_json`, `too_many_files` / `too_many_parts` (400), `unauthorized` (401), `signin_required` (401, behind a gate: no valid sign-in, the message says why), `forbidden` (403, missing scope), `account_not_allowed` (403, not in `AUTH_ALLOWED_DOMAINS` / `AUTH_ALLOWED_EMAILS`), `cross_site` (403, a state-changing request from another site's page), `not_local` (403, `AUTH_MODE=local` reached from outside this computer), `host_not_allowed` (421), `auth_unavailable` (503, the gate's signing keys cannot be fetched), `rate_limited` / `too_many_asks` / `too_many_analyses` (429), `payload_too_large` (413), `unsupported_media_type` / `not_sor` (415), `unreadable_sor` / `analysis_failed` / `analysis_timeout` (422), `trace_not_found`, `route_not_found`, `event_not_found` (404), `no_route_match` / `no_route_hint` (422, pass `route_id`), `locate_failed` (422), `analyzer_busy` / `busy` (503, retry shortly), `internal_error` (500).

## Endpoints

### GET /healthz

`{ "ok": true }`. No auth. For load balancers and the container health check.

### GET /v1/status

```json
{
  "service": "backscatter-api", "version": "0.1.0", "environment": "production",
  "auth": { "mode": "proxy", "via": "gate", "key_id": "u1a2b3c4d5e6f7a8", "scopes": ["read", "locate", "ask"], "user": "tech@example.com", "name": "A. Tech", "gate": "cloudflare" },
  "providers": [
    { "name": "backscatter", "ready": true, "status": "8 Backscatter training routes (fictional Maine plant, Northline Fiber)." },
    { "name": "file", "ready": true, "status": "..." },
    { "name": "vetro", "ready": true, "status": "VETRO v3 (Integrations API) at https://api.vetro.io: token set (personal class, budget 10 requests per 10 s), read-only endpoints only. ..." }
  ],
  "ai": { "provider": "bedrock_mantle", "model": "openai.gpt-oss-20b", "api": "chat", "max_steps": 8 },
  "store": { "entries": 3, "persist": "memory", "ttl_min": 60 },
  "limits": { "max_upload_mb": 20, "rate_limit_per_min": 120 },
  "mcp": { "http": "/mcp", "file_root": false }
}
```

### POST /v1/traces

Upload and analyze one `.sor` file.

- `multipart/form-data` with the file in field `file` (optional field `launch_m`), or
- `application/octet-stream` with the raw bytes (optional `?name=shot.sor`, `?launch_m=1000`, or header `X-File-Name`).

`201`:

```json
{
  "id": "1789da07bf0b7cdb",
  "trace": { "id": "...", "fileName": "shot.sor", "sha256": "...", "meta": { "wavelengthNm": 1550, "pulseNs": 100, "ior": 1.4682, "cableId": "F2", "...": "..." },
             "events": [ { "id": "sor-3", "source": "sor", "type": "end", "xM": 7387.8, "lossDb": null, "reflDb": null, "flags": ["confirmed-by-engine"] } ],
             "sorEvents": [], "engineEvents": [], "endM": 7387.8, "launch": { "detected": true, "xM": 1000.0, "note": "..." }, "warnings": [] },
  "fault": { "event": { "id": "sor-3", "...": "..." }, "why": "The fiber ends at 7,388 m ...", "alternatives": [] },
  "expires_at": "2026-09-24T07:10:00.000Z"
}
```

The trace id is the first 16 hex characters of the file's sha256. Uploading the same bytes again with the same key reuses the analysis (and refreshes the expiry). Parse and analysis run in worker threads with a hard timeout (`ANALYZE_TIMEOUT_MS`, default 10 s). The engine's raw result is never returned. Text from the file (`meta.comment`, `cableId`, ...) is cleaned of control characters and length-capped.

```sh
curl -s -H "Authorization: Bearer $KEY" -F file=@shot.sor http://127.0.0.1:8080/v1/traces
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/octet-stream' --data-binary @shot.sor 'http://127.0.0.1:8080/v1/traces?name=shot.sor'
```

### GET /v1/drive

Google Drive status: `{ ready, status, mode, account, roots: [{ id, name, kind, error? }] }`. Scope `read`. See [google-drive.md](google-drive.md).

### GET /v1/drive/files?folder=&q=&page=

Scope `read`. No parameters: the configured folders and shared drives. `folder` (id or link): its subfolders and `.sor` files, newest first, one page (`next_page` for more). `q`: files whose name starts with the text, inside the configured folders only. Other files are counted in `other_files`, not listed. A folder outside the configuration is `403 drive_outside_folders`.

```json
{ "folder": { "id": "1AbC...", "name": "Rt 186 job" }, "items": [{ "id": "1XyZ...", "name": "F2-s1-1550.sor", "kind": "file", "size": 31744, "modified_time": "2026-09-21T01:15:00.000Z", "trace": true }], "other_files": 1, "next_page": null }
```

### POST /v1/drive/import

Scope `locate` (costs 2 rate-limit tokens, like an upload). Body `{ "file": "<id, drive:<id> or a drive.google.com link>", "launch_m"?: 1000 }`. Loads the `.sor` file and analyzes it like `POST /v1/traces`; `201` with the same body plus `drive: { file_id, name, modified_time, root }`. Errors: `drive_outside_folders` (403), `drive_not_found` / `drive_trashed` (404), `drive_native_doc` / `drive_wrong_type` (415), `payload_too_large` (413), `drive_is_folder` / `invalid_drive_ref` (400), `drive_auth` (502), `drive_not_configured` (503).

### GET /v1/traces/:id

`{ id, trace, fault, expires_at }`.

### GET /v1/traces/:id/samples?max=4000

Min/max decimation of the display samples (dB) for plotting. `max` is 100 to 20000 bins (default 4000); bin `i` covers samples `[i * bin_samples, (i + 1) * bin_samples)`, starting at display 0 m.

```json
{ "id": "...", "n": 15672, "spacing_m": 1.276, "bin_samples": 4, "bin_m": 5.104, "min": [-31.2, ...], "max": [-30.9, ...] }
```

### DELETE /v1/traces/:id

`204`. Removes the trace from memory and, with `PERSIST_DIR`, from disk.

### GET /v1/routes?q=

`{ "routes": [RouteSummary] }` from every ready provider. `q` filters on name, ends, cable and id.

### GET /v1/routes/:id

`{ "route": PlantRoute }` (ids are provider prefixed: `bs:plowed-under`, `file:...`, `vetro:...`).

### POST /v1/routes/find

Body (at least one field): `{ "cable_id": "F2", "fiber_id": "F2 001", "location_a": "Gouldsboro hut", "location_b": "FDH-PH", "text": "Rt 186" }`.

`{ "candidates": [RouteSummary with matchScore 0..1 and matchWhy] }`, best first.

### POST /v1/locate

Place one event or distance on a route.

```json
{ "trace_id": "1789da07bf0b7cdb", "route_id": "bs:plowed-under", "event_id": "sor-3" }
```

Instead of `event_id` (an event id, or `"end"`), give `display_m`. Optional: `direction` (`A` | `B`, default from the file's locations), `launch_m` (default: detected), `helix_factor_pct` (override), `calibrate` (`auto` | `off`).

Response: `{ trace_id, route_id, event, display_m, input, direction_why, result: LocateResult, notes, report_location_args }`. `result` carries `where` (span or structure and offset), `groundFt`, `cableFt`, `fiberM`, `uncertaintyFt` with its sources, `searchWindow`, `corrections` (the math, in order), `calibration`, `nearestMark` (expected jacket mark) and `warnings`.

### POST /v1/locate-fault

One shot: `{ "trace_id": "...", "route_id": "optional" }`.

1. Picks the fault (`pickFaultEvent`).
2. Without `route_id`, matches the route from the file's cable ID, fiber ID and A/B locations (the direction too: locations reversed against the route mean a shot from the B end).
3. Re-picks against the route's expected far end, with as-built refinements: a step at the far end is the far-end equipment (splitter, panel), not the fault; one-way losses at dissimilar-fiber splices are corrected for the backscatter difference; a bad launch-end (FDP) connector is a candidate; an end that fades into the noise is not called a break.
4. If no launch cable was detected, tests whether the first reflective event is the launch end by how many known splice points line up.
5. Calibrates and locates.

Response: `{ trace_id, route_id, route_name, answer (plain text), confidence, fault, route_choice, input, direction_why, result, alternatives, warnings, report_location_args }`.

### POST /v1/ask

Either multipart (`file`, `note`, optional `route_id`, `launch_m`), which uploads first, or JSON `{ "trace_id": "...", "note": "Customers down on Rt 186 ...", "route_id": "optional" }`.

With `AI_PROVIDER=bedrock_mantle` the agent runs (tools, then `report_location`); otherwise the deterministic one-shot answers.

```json
{
  "answer": "Go to the span P-96 to P-97: the fault is about 21 ft past P-96 ...",
  "location": { "route_id": "bs:plowed-under", "span_from": "P-96", "span_to": "P-97", "offset_ft": 21, "ground_ft": 19307, "confidence": "medium", "explanation": "...", "source": "model" },
  "locate": { "where": "span", "span_from": "P-96", "...": "the deterministic numbers behind the location" },
  "toolTrace": [ { "step": 1, "tool": "locate_fault", "args": "{...}", "ok": true, "ms": 12, "summary": "..." } ],
  "model": "openai.gpt-oss-20b", "api": "chat",
  "usage": { "input_tokens": 4410, "output_tokens": 380, "total_tokens": 4790, "model_calls": 2 },
  "deterministic": false, "fallback": false, "steps": 2, "invalidToolCalls": 0, "rejectedReports": 0,
  "latencyMs": 2310, "warnings": [], "traceId": "...", "routeId": "bs:plowed-under"
}
```

- `answer` and `location.explanation` are always built from tool output. The model's own words, unchecked, are in `modelNote`, only when its pick was accepted cleanly; after a disagreement or a rejected report they are withheld (`modelNoteWithheld: true`).
- `fallback: true` (with `fallbackReason`) means the returned location is the deterministic one: the model did not finish with a valid `report_location`, ran past the deadline (`AGENT_DEADLINE_MS`, default 90 s), was truncated twice, or disagreed.
- `disagreement: true` means the model finished with a different pick; it is returned only as `alternative`, behind the deterministic answer (confidence `low`).
- `location.source` says which one you are reading.
- Concurrency: at most `ASK_MAX_PER_KEY` asks per key (429 `too_many_asks`) and `ASK_MAX_CONCURRENT` in total (503 `busy`). An ask stops when the client disconnects.

### POST /v1/vetro/webhook/:secret

Off unless `VETRO_WEBHOOK_SECRET` is set. For VETRO's webhook deliveries (create the webhook in the VETRO portal's Webhooks tab with this URL). No API key: the secret in the path is the credential; a wrong one gets a plain 404. Body: the JSON array of events VETRO sends (`[{ "meta": { "eventType": "feature.updated" }, "data": { "vetro_id": "..." } }]`, at most 10,000). Feature and change set events drop the cached VETRO feature pages so the next route build reads VETRO again; nothing is fetched while VETRO waits.

```json
{ "ok": true, "received": 2, "events": { "feature.updated": 1, "feature.created": 1 }, "invalidated": 1 }
```

### GET /openapi.json

OpenAPI 3.1 for all of the above.

### POST /mcp

MCP Streamable HTTP, stateless, JSON responses (`GET` and `DELETE` return 405). Same API keys (scope `locate`). One JSON-RPC message per request: batches are refused (400). Tools: `locate_fault`, `locate_event`, `analyze_trace`, `find_route`, `get_route`, and with Google Drive configured `drive_list` and `drive_import`. `analyze_trace.file_path` is offered only over stdio, never here.

```sh
claude mcp add --transport http backscatter https://bsx.example.net/mcp --header "Authorization: Bearer $KEY"
```
