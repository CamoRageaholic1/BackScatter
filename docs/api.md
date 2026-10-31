# REST API

Base URL: wherever the service listens (default `http://127.0.0.1:8080`). The OpenAPI 3.1 document is at `GET /openapi.json` (generated from the same zod schemas that validate requests).

## Conventions

- **Auth**: `Authorization: Bearer <key>` or `X-API-Key: <key>` on every route except `GET /healthz` and `GET /` (the page shell). Missing or wrong key: `401 unauthorized`. Behind a sign-in gate (`AUTH_MODE=proxy`) the gate's signed token is the credential, and API keys, when configured, still work for scripts; with `AUTH_MODE=local` no key is needed from this computer. See [auth.md](auth.md).
- **Scopes**: `API_KEYS=key:read+locate` limits a key. `read`: status, routes, own traces and samples, OpenAPI, `POST /v1/routes/find`, Drive listing, and the workbench reads (cursor measurements, grading, shot quality, profiles, comparisons, the cable batch, reports and exports). `locate`: `POST /v1/traces`, `/v1/drive/import`, `/v1/locate`, `/v1/locate-fault`, labels and hand-added events (`POST` and `DELETE` on `/v1/traces/:id/labels` and `/v1/traces/:id/events`), `DELETE /v1/traces/:id`, `/mcp`. `ask`: `/v1/ask`. A key without a suffix has all three; a missing scope is `403 forbidden`. `/v1/status` shows the scopes of the calling key.
- **Audit**: uploads, locates, asks, deletes, MCP locate calls, label changes (`label`), hand-added events (`event_add`, `event_remove`) and downloads (`export`) are recorded as JSON lines (`AUDIT_LOG`): key id, trace sha256, route, span, deterministic or model, the event id and role, the export format. No file text.
- **Errors**: always JSON, always this shape, with the request id to quote:

  ```json
  { "error": { "code": "trace_not_found", "message": "No trace 0123456789abcdef. Traces expire after 60 minutes; upload the file again.", "request_id": "5f0c..." } }
  ```

  Validation errors add `issues: [{ path, message }]`.
- **Request ids**: every response has `X-Request-Id`. Send your own (`X-Request-Id`, 8 to 64 of `A-Za-z0-9._:-`) to correlate logs.
- **Rate limit**: per key token bucket (`RATE_LIMIT_PER_MIN`, `RATE_LIMIT_BURST`); `429 rate_limited` with `Retry-After`. Uploads, `/v1/compare` and the fiber PDF cost 2 tokens, `/v1/cable` and the cable reports 4, `/v1/ask` 5.
- **Units**: JSON numbers are meters for OTDR distances (`*_m`: display distance with the IOR set on the unit), dB for loss, negative dB for reflectance. The words and files the server writes for a person (the `/v1/ask` answer, next steps and warnings, grading, comparison and cable text, worked steps, the CSV and PDF) follow `units=ft|m`: a query parameter on any `/v1` request, or `units` in a JSON body. Feet show 0 decimals with thousands separators (1 decimal under 100 ft) and add `(x.xx mi)` at one mile or more in the long style; meters show 1 decimal, and kilometers with 3 decimals from 10 km. The default is `DEFAULT_UNITS` (`ft`). Anything else is `400 invalid_units`. The CSV headers name the unit (`distance_ft`, `length_ft`, `worst_event_ft`, `fault_ft`, or the `_m` names). The `.sor` export keeps its data whatever the unit. Request fields that are distances (`expected_length_m`, `launch_m`, `x_m`, `a_m`, `b_m`, `receive_cable_m`) are always meters.
- **Traces** are scoped to the API key (or signed-in account) that uploaded them and expire `TRACE_TTL_MIN` minutes after upload. A key holds at most `TRACE_MAX_PER_KEY` (default 200) traces; the oldest of its own goes first. Another key's trace id is `404 trace_not_found`, on every route that takes one.

Common error codes: `invalid_request`, `invalid_units`, `invalid_json`, `too_many_files` / `too_many_parts`, `invalid_label`, `invalid_profile`, `too_many_events` (400), `unauthorized` (401), `signin_required` (401, behind a gate: no valid sign-in, the message says why), `forbidden` (403, missing scope), `account_not_allowed` (403, not in `AUTH_ALLOWED_DOMAINS` / `AUTH_ALLOWED_EMAILS`), `cross_site` (403, a state-changing request from another site's page), `not_local` (403, `AUTH_MODE=local` reached from outside this computer), `host_not_allowed` (421), `auth_unavailable` (503, the gate's signing keys cannot be fetched), `rate_limited` / `too_many_asks` / `too_many_analyses` (429), `payload_too_large` (413), `unsupported_media_type` / `not_sor` (415), `unreadable_sor` / `analysis_failed` / `analysis_timeout` (422), `trace_not_found`, `route_not_found`, `event_not_found` (404), `no_route_match` / `no_route_hint` (422, pass `route_id`), `locate_failed`, `span_invalid` (422), `analyzer_busy` / `busy` (503, retry shortly), `internal_error` (500).

## Endpoints

### GET /healthz

`{ "ok": true }`. No auth. For load balancers and the container health check.

### GET /v1/status

```json
{
  "service": "backscatter-api", "version": "2.3.0", "environment": "production",
  "auth": { "mode": "proxy", "via": "gate", "key_id": "u1a2b3c4d5e6f7a8", "scopes": ["read", "locate", "ask"], "user": "tech@example.com", "name": "A. Tech", "gate": "cloudflare" },
  "providers": [
    { "name": "backscatter", "ready": true, "status": "8 Backscatter training routes (fictional Maine plant, Northline Fiber)." },
    { "name": "file", "ready": true, "status": "..." },
    { "name": "vetro", "ready": true, "status": "VETRO v3 (Integrations API) at https://api.vetro.io: token set (personal class, budget 10 requests per 10 s), read-only endpoints only. ..." }
  ],
  "ai": { "provider": "bedrock_mantle", "model": "openai.gpt-oss-20b", "api": "chat", "max_steps": 8, "review": { "available": false, "model": null } },
  "store": { "entries": 3, "held": 2, "persist": "memory", "ttl_min": 60 },
  "limits": { "max_upload_mb": 20, "trace_max_per_key": 200, "rate_limit_per_min": 120 },
  "mcp": { "http": "/mcp", "file_root": false }
}
```

`store.held` is how many traces the calling key holds now and `limits.trace_max_per_key` is `TRACE_MAX_PER_KEY` (default 200): past it, that key's oldest trace is dropped for each new one. The page reads both to warn before a big upload. Neither carries a secret.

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

The trace id is the first 16 hex characters of the file's sha256. Uploading the same bytes again with the same key reuses the analysis (and refreshes the expiry); the answer then has `"reused": true`, and the labels and hand-added events kept on that trace come back with it (the page says so and offers Undo). Parse and analysis run in worker threads with a hard timeout (`ANALYZE_TIMEOUT_MS`, default 10 s). The engine's raw result is never returned. Text from the file (`meta.comment`, `cableId`, ...) is cleaned of control characters and length-capped.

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

`{ id, trace, fault, expires_at }`. `trace` is the labeled view: hand-added events are in `trace.events`, labels are applied, and `trace.labels` lists them ([labels.md](labels.md)). `fault` is picked from that view.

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

With `AI_PROVIDER=bedrock_mantle` or `anthropic` the agent runs (tools, then `report_location`); otherwise the deterministic one-shot answers.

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
- `outcome` (also on `finding.outcome`) says what kind of answer it is, and `headline` is the answer's first sentences (the outcome and where; no verdict, no next steps). Only `break` claims a break:

  | `outcome` | When | Headline starts |
  |---|---|---|
  | `break` | an expected length was given and the light ends short of it (not just fading into the noise) | `Break: the light ends at ...` |
  | `end_of_fiber` | the pick is the end of the light and no expected length was given (or the trace fades into the noise before it) | `Far end of the light at ... This is not proof of a break; enter the expected length to check for one.` |
  | `reaches_expected` | the fiber reaches the expected length and the picked event is under its limits | `No break found: the fiber reaches its expected length ...` |
  | `event_of_concern` | the picked event's loss or reflectance is over its limit or within a small margin of it (loss 0.05 dB or 10 %, reflectance 1 dB): `Marginal event` when within the margin | `No break found ...` (when the fiber reaches its length), then `Event of concern, not a break` or `Marginal event, not a break` |
  | `marked_fault` | a person labeled the event as the fault | `Marked by hand as the fault: ...` |
  | `no_clear_fault` | no expected length, no end of the light, nothing near a limit | `No clear fault: ...` |

  The verdict (`grade`, and the answer's `Verdict:` line with its reason) comes only from grading against the default profile, or from the ends-short check when an expected length is given. A position-only answer (the model's pick could not be cross-checked or rebuilt) has `outcome: null`.
- Concurrency: at most `ASK_MAX_PER_KEY` asks per key (429 `too_many_asks`) and `ASK_MAX_CONCURRENT` in total (503 `busy`). An ask stops when the client disconnects.

### POST /v1/traces/:id/review

The AI second opinion: advisory notes from a vision model on the trace pictures. Off unless the operator sets `REVIEW_ENABLED=true`, and only with `AI_PROVIDER=anthropic` (with Bedrock Mantle or `AI_PROVIDER=off` it answers 409 `review_unavailable`, and `/v1/status` reports `ai.review.available: false`). Scope `ask`; rate-limit cost 6. The model is `ANTHROPIC_REVIEW_MODEL` (default `claude-opus-5-5`; `/v1/ask` keeps `ANTHROPIC_MODEL`). It never runs by itself, never feeds `/v1/ask`, and never changes the fault, the verdict or the next steps.

Body (JSON, strict, at most 4 KB, all optional): `{ "units": "ft" | "m", "expected_length_m": 9000, "include_image": true }`. `expected_length_m` is context for the code's own answer only; `include_image` also returns the two pictures as base64 PNG.

```json
{
  "trace_id": "33495250ceeb2f70", "advisory": true, "title": "AI second opinion",
  "status": "ok", "model": "claude-opus-5-5", "units": "ft",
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

- `status`: `ok`; `nothing_found` (no observations, or every one was dropped); `declined` (the model refused); `invalid_output` (the answer could not be used, even after one repair turn).
- `kind`: `unmarked_event`, `bend`, `ghost`, `launch_problem`, `receive_problem`, `gainer`, `noise_floor`, `dynamic_range`, `suspicious_splice`, `other`.
- The model only points: `x_m` is its reading off the meter axis, snapped by the code to the nearest event within the tolerance (`near_event_id`) or to a sample. The tolerance is the largest of 10 m, the pulse width, 0.5% of the distance and 3 overview pixels. `measured` is the code's: the event's loss, or a 5-point LSA loss on the samples. `display` is the code's text in the request's unit, marked "approx.".
- Validation: at most 8 observations; positions outside the data are dropped (`out_of_range`); two at the same spot become one (`duplicate`, the more severe kept); the rest past 8 are `over_cap`. In `check_next` and `rationale` every number with a distance or loss unit becomes "[distance removed]" or "[value removed]", the verdict words (pass, fail, verdict, in / out of spec) are removed, and text that copies five words in a row from the file's own text is replaced by a fixed sentence.
- Errors: 404 `trace_not_found` (also for another key's trace), 409 `review_unavailable`, 429 `too_many_asks` and 503 `busy` (the review shares the ask limits, `ASK_MAX_PER_KEY` and `ASK_MAX_CONCURRENT`), 502 `review_failed`, 504 `review_timeout` (`REVIEW_DEADLINE_MS`, default 60 s). It stops when the client disconnects.
- Audit: action `review` with the trace, its sha256, the count, the kinds and the status; no model text.

### GET /v1/traces/:id/plot.png?view=overview|ends

The picture the AI second opinion sees, drawn by the code (deterministic, no model). Scope `read`; cost 2. `view=overview` (default, 1536 x 768): the whole trace trimmed a little past the end, dB grid, distance ticks in meters, OTDR events as blue triangles, engine events as red diamonds, hand-added events as green squares, the fault as a heavy orange line, each marker with its event id. `view=ends` (1536 x 384): the launch end (the first 5% of the overview) and the far end, zoomed. No text from the file is drawn. Optional `expected_length_m` (for the fault line). The `x-image-sha256` header matches `images[].sha256` in the review.

### POST /v1/vetro/webhook/:secret

Off unless `VETRO_WEBHOOK_SECRET` is set. For VETRO's webhook deliveries (create the webhook in the VETRO portal's Webhooks tab with this URL). No API key: the secret in the path is the credential; a wrong one gets a plain 404. Body: the JSON array of events VETRO sends (`[{ "meta": { "eventType": "feature.updated" }, "data": { "vetro_id": "..." } }]`, at most 10,000). Feature and change set events drop the cached VETRO feature pages so the next route build reads VETRO again; nothing is fetched while VETRO waits.

```json
{ "ok": true, "received": 2, "events": { "feature.updated": 1, "feature.created": 1 }, "invalidated": 1 }
```

### GET /openapi.json

OpenAPI 3.1 for every route on this page, the workbench included.

### POST /mcp

MCP Streamable HTTP, stateless, JSON responses (`GET` and `DELETE` return 405). Same API keys (scope `locate`). One JSON-RPC message per request: batches are refused (400). Tools: `locate_fault`, `locate_event`, `analyze_trace`, `find_route`, `get_route`, the read-only workbench tools `grade_trace`, `trace_quality`, `measure_trace`, `compare_traces` and `cable_summary`, `trace_plot` (the picture as MCP image content, `view` overview or ends; deterministic), and with Google Drive configured `drive_list` and `drive_import`. `analyze_trace.file_path` is offered only over stdio, never here. No tool changes labels or hand-added events.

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

Ids are `man-1`, `man-2`, ... The type is `reflective` or `nonreflective`; label the event for anything else. A warning says when an event is already at about that distance (label that one instead).

Errors: `invalid_request` (400) for a cursor off the trace; `too_many_events` (400) past 100 hand-added events on one trace.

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

`200`: `{ trace_id, tool, ...result }`. A value that cannot be measured is `null` with the reason (`reason` or `refused`). Errors: `invalid_request` (400) for a missing cursor or one off the trace.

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
  "launch_end": "sor-2", "receive_start": 9300, "receive_cable_m": 300,
  "wavelength_nm": 1550, "connector_kind": "upc", "connector_kind_by_event": { "sor-3": "apc" },
  "reference_grade_cords": false, "budget_counts": { "connectors": 4, "splices": 12, "splitters": 0 },
  "route_id": "bs:plowed-under"
}
```

`launch_end` and `receive_start` are an event id or a display distance. `profile` is an id from `GET /v1/profiles` or a job profile object ([pass-fail.md](pass-fail.md#a-jobs-own-profile)). `route_id` supplies the cable's group index (fiber length) and the route checks for shot quality.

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

`pass` on a check is `true`, `false`, or `null` (not graded, `why` says why). Errors: `invalid_profile` (400, one line per problem in the profile), `span_invalid` (422: a span end not on the trace, the end before the start, an implausible group index), `route_not_found` (404).

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:8080/v1/traces/$ID/grade | jq '.grade.summary'
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"profile":"iso-iec-14763-3-os2","connector_kind":"apc"}' http://127.0.0.1:8080/v1/traces/$ID/grade | jq '.grade.reasons'
```

### GET /v1/traces/:id/quality?route_id=&expected_length_m=&other_wavelengths_nm=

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
{ "kind": "bidirectional", "a": "1789da07bf0b7cdb", "b": "2a41c0e9d3b7f615", "locate": true, "route_id": "bs:plowed-under" }
```

| `kind` | `a` | `b` | `result` |
|---|---|---|---|
| `bidirectional` | the shot from the A end | the shot from the B end | the two-way average per event, both lengths (`bidirectional`) |
| `wavelengths` | either wavelength | the other | the bend check (`bendCheck`); the response also names `short` and `long` |
| `baseline` | the baseline (acceptance or last good shot) | today's shot | what changed, ranked; `topChange` is the likely fault (`compareBaseline`) |

`200`: `{ kind, a, b, result, locate? }`. `locate: true` needs the `locate` scope (`403 forbidden` without it), and each placement is audited as `locate`. For `bidirectional`, when a route is known (`route_id`, or the one the first file matches) and it shows the first trace was shot from the route's B end and the second from the A end, the two are swapped: the response then has `swapped: true` and `swap_note`, and `a` / `b` are the A to B and B to A shots. With `locate: true`:

- `bidirectional`: `locate_fault` on each shot, `locate: { from_a: { route_id, direction, ground_ft, summary, event_id }, from_b: { ... }, agreement_ft, note }`. Close agreement confirms the distance; a large gap points at the as-built (slack, helix) or at two faults.
- `baseline`: today's shot placed at the top change, `locate: { route_id, display_m, ground_ft, summary, where }`. The route is `route_id`, else the one today's file matches.
- `wavelengths`: `locate` is ignored.

A side that cannot be located carries `{ error }` in its place. These locates run with the `read` scope of the comparison and are not written to the audit log (the same holds for the clusters `POST /v1/cable` places, and for `fault=1` on a report, which is recorded as its export). Errors: `invalid_request` (400) for the same trace twice, or two traces at the same wavelength for `wavelengths`; `trace_not_found` (404).

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"kind\":\"wavelengths\",\"a\":\"$ID1310\",\"b\":\"$ID1550\"}" http://127.0.0.1:8080/v1/compare | jq '.result.likely'
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"kind\":\"baseline\",\"a\":\"$BASE\",\"b\":\"$ID\",\"locate\":true}" http://127.0.0.1:8080/v1/compare | jq '{top: .result.topChange, locate}'
```

### POST /v1/cable

Scope `read`, 4 rate-limit tokens. Many fibers of one cable: a row per fiber graded against the profile, clusters where several fibers break or lose light at the same distance (a cut or damage), and outliers ([multi-trace.md](multi-trace.md#whole-cable-batch-cablets)).

```json
{ "trace_ids": ["1789da07bf0b7cdb", "2a41c0e9d3b7f615", "..."], "expected_length_m": 8000, "profile": "tia-568.3-e-osp", "route_id": "bs:plowed-under" }
```

`trace_ids`: 2 to 432, duplicates dropped. `expected_length_m`: the fiber length from the fiber start (launch cable excluded). `profile`: an id or a job profile object.

`200`:

```json
{
  "summary": { "traces": 24, "fibers": 24, "cableIds": ["F2"], "wavelengthsNm": [1550], "expected": { "lengthM": 8000, "how": "given", "toleranceM": 160 },
               "rows": [ { "traceId": "...", "fiberId": "001", "lengthM": 7998.4, "totalLossDb": 2.21, "status": "reaches-end", "worstEvent": { "...": "..." } } ],
               "clusters": [ { "kind": "cut", "fiberM": 5230.5, "fiberCount": 6, "fibers": [], "note": "..." } ], "outliers": [], "warnings": [], "steps": [] },
  "grades": { "1789da07bf0b7cdb": { "pass": true, "summary": "PASS: ...", "reasons": ["..."] }, "2a41c0e9d3b7f615": { "error": "..." } },
  "locate": [ { "fiber_m": 5230.5, "kind": "cut", "fibers": 6, "route_id": "bs:plowed-under", "ground_ft": 17410, "summary": "...", "where": { "...": "..." } } ]
}
```

`locate` is present when the body has `locate: true` (locate scope, else `403 forbidden`), there are clusters, and a route is known: `route_id`, else the one the first trace's file matches. The first 5 clusters are placed, each through its first fiber, and each placement is audited as `locate`. A bad profile is `400 invalid_profile`. A fiber that ends short of the others is graded FAIL (no continuity to the far end), whatever its events grade as. A fiber that cannot be graded carries `{ error }` in `grades`.

```sh
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"trace_ids\":[\"$ID1\",\"$ID2\",\"$ID3\"],\"expected_length_m\":8000}" http://127.0.0.1:8080/v1/cable | jq '.summary.clusters, .locate'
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

Fiber files take query parameters, all optional: `profile` (an id), `route_id`, `launch_end`, `receive_start`, `receive_cable_m`, `connector_kind`, `fault=1` (locate the fault and print it), `title`, `company`, `tech` (default: the signed-in user), and `bom=1` (CSV: a UTF-8 byte order mark for Excel). The cable files take the `POST /v1/cable` body plus `job: { title, company, tech, date }` and `bom`. Responses are attachments (`Content-Disposition: attachment`, `Cache-Control: no-store`). An unknown profile on a fiber file is `invalid_profile` (400).

```sh
curl -s -OJ -H "Authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/traces/$ID/report.pdf?fault=1&tech=A.%20Tech"
curl -s -OJ -H "Authorization: Bearer $KEY" "http://127.0.0.1:8080/v1/traces/$ID/labeled.sor"
curl -s -OJ -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"trace_ids\":[\"$ID1\",\"$ID2\"]}" http://127.0.0.1:8080/v1/cable/report.csv
```

### Workbench tools on MCP

The same functions, read-only, for MCP clients (not the agent). They grade and read what is stored; none of them changes labels or hand-added events.

| Tool | Arguments | REST equivalent |
|---|---|---|
| `grade_trace` | `trace_id`, `profile?` (id), `launch_end?`, `receive_start?`, `connector_kind?`, `route_id?` | `POST /v1/traces/:id/grade` |
| `trace_quality` | `trace_id`, `route_id?`, `expected_length_m?` | `GET /v1/traces/:id/quality` |
| `measure_trace` | `trace_id`, `tool`, `x_m?`, `a_m?`, `b_m?` (default windows only) | `POST /v1/traces/:id/measure` |
| `compare_traces` | `kind`, `a`, `b`, `locate?`, `route_id?` | `POST /v1/compare` |
| `cable_summary` | `trace_ids`, `expected_length_m?`, `profile?` (id), `route_id?` | `POST /v1/cable` |

Outputs are compact, with a one-line `summary` built from numbers and ids. File text stays in `untrusted_file_text` (`cable_summary` puts the fiber ids there).
