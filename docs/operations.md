# Operations

How to run BackScatteR day to day: check it is alive, read its logs and audit records, size it, rotate keys, upgrade and roll back, renew the security contact, and find out what an error means. It is written for the person on call.

The short version of what is **not** here yet, so you do not look for it: there is no metrics endpoint, no image signing, and no support for more than one instance (see [architecture.md](architecture.md#what-is-not-here-yet)). Continuous integration (CI, the checks that run on every change) is one GitHub workflow, `.github/workflows/ci.yml`, run on every pull request and every push to `master`; it checks, it does not release, so the [release checklist](#before-a-release) is still the check before a release. Health is one URL: `/healthz` answers the liveness check and `/healthz?ready=1` the readiness check. Everything else below is what exists today.

Configuration names are explained in [configuration.md](configuration.md). The design is in [architecture.md](architecture.md).

## Health checking

| Check | What it tells you | What it does not |
|---|---|---|
| `GET /healthz` (no credential): the **liveness** check | The process is running and answers HTTP. Always `200` with `{"ok":true}`, also while it shuts down. | Nothing else: not the worker threads, not the disk, not the database, not the AI provider, not whether the sign-in gate's keys can be fetched. |
| `GET /healthz?ready=1` (no credential): the **readiness** check, whether new work should be sent here | `200` with `{"ready":true}` when the service has finished starting, is not shutting down and, with `DATABASE_URL`, the database answers a `SELECT 1`. Otherwise `503` with `{"ready":false}` and `Retry-After: 5`. The answer never says why (it is public); the log does, once each time the answer changes: `readiness: not ready: still starting`, `... shutting down`, `... database error (SQLSTATE 08006)` or `... the database did not answer within 1500 ms`, and `readiness: ready`. The database is asked at most once every 2 s, one `SELECT` at a time, waiting 1.5 s at most, so probes cannot load it. Any other value of `ready` is a `400`. | The same things liveness does not check, apart from the database. A pod that is ready can still fail an upload. |
| `GET /v1/status` (needs a credential) | The version, the auth mode, whether an AI provider and the second opinion are set up, how many traces are stored and how many the caller holds, the limits, and the settings with secrets left out. | It does not call the AI provider. `ai.keySet` says only that a key is present. |
| A real upload and ask | The whole path: worker pool, analysis, answer. | Costs a trace slot. Delete the trace afterwards. |

Where the probes are wired:

- **Docker image and Compose:** `wget` against `/healthz` (liveness) every 30 s, 3 s timeout, 3 retries (the image's own check also allows a 10 s start period; the Compose one has none). `docker compose ps` shows `healthy`. Both stay on liveness, so a database outage does not mark the container unhealthy.
- **EKS template:** readiness on `/healthz?ready=1` (every 10 s, 3 s timeout) and liveness on `/healthz` (every 30 s, start after 10 s, three failures). A pod that cannot reach its database, or is shutting down, leaves the load balancer but is not restarted. A pod that is alive but cannot analyze files still counts as ready.
- **Behind a gate:** let `/healthz` through without sign-in (with its query string, `?ready=1`), or the probes fail. `/mcp` too if MCP clients use API keys ([auth.md](auth.md)).

A useful smoke test after any change, from the machine running it (auth mode `local`; add a key header otherwise):

```sh
curl -s http://127.0.0.1:8080/healthz
curl -s 'http://127.0.0.1:8080/healthz?ready=1'
curl -s http://127.0.0.1:8080/v1/status | jq '{version, ai, store}'
```

For a full end-to-end check, upload a sample and ask, as in the [quickstart](quickstart.md).

### Stopping

On `SIGTERM` or `SIGINT` the service shuts down in steps:

1. It stops taking requests. The server stops listening: **a new connection is refused outright** (the caller sees a connection error, not an HTTP answer, and so does a probe of `/healthz`). A request that still arrives on a connection that is already open gets `503 shutting_down` with `Retry-After: 5` and `Connection: close`; `GET /healthz` on such a connection keeps answering `{"ok":true}`, and `GET /healthz?ready=1` answers `503 {"ready":false}` from this moment. Idle connections are closed.
2. Requests already running carry on and finish normally, and their audit records are written. As soon as none is running, every connection is cut, so a client that has sent half a request's headers cannot hold the process up.
3. If some are still running after `SHUTDOWN_DEADLINE_MS` (default: the longest request plus 20 s, 200 s), the service ends them: every open ask and review is aborted through its abort path and answered `503 shutting_down` (the caller sends it again and another instance takes it) and its audit record says `"status":"shutting_down"`, the worker pools are closed (an analysis or a measurement still running is answered `503 shutting_down` too), and after a short grace (5 s for the aborted requests to answer, then 2 s) the connections that are left are cut.
4. The process exits: status 0 when every running request finished or was answered, status 1 when connections had to be cut.

A second `SIGTERM` or `SIGINT` exits at once (status 1), unless it arrives within a second of the first (one Ctrl-C under `npm start` is delivered twice, and that must not skip the drain). The log says `shutting down`, `shutdown deadline reached ...` (with how many were aborted) and `shutdown complete`.

**Why 200 s (EKS).** The numbers are in `src/http/shutdown.ts` and match [eks.md](eks.md#shutdown):

| | Seconds |
|---|---|
| `terminationGracePeriodSeconds` (counted from the start of `preStop`) | 270 |
| minus the `preStop` sleep (the load balancer stops routing here) | 30 |
| = time between `SIGTERM` and the kubelet's kill | **240** |
| Longest request the server allows: `AGENT_DEADLINE_MS` 90 + analysis queue and time 90 (`ANALYZE_TIMEOUT_MS` 10 x (`ANALYZE_QUEUE` 16 / `ANALYZE_WORKERS` 2 + 1)), or a measurement when that is longer (its deadline, the measure timeout 7 per tool x (queue 48 / 2), plus one tool: 168 + 7 = 175, shorter with the defaults) | 180 |
| `SHUTDOWN_DEADLINE_MS` default: that plus 20 (computed from the settings above, so it follows them) | **200** |
| After the deadline: aborted asks answer (up to 5), cut the rest (up to 2), close the pool | about 8 |
| Slack before the kill | 30 or more |

`CONNECTION_TIMEOUT_MS` (default 210 s, the same 180 s plus 30 s) is how long a socket may carry no traffic, even while a request runs on it; it is not a request length, so the deadline is built from the 180 s, not from it. A request that starts before the target is deregistered is at most 30 s old at `SIGTERM` and finishes inside the 180 s. If you raise `AGENT_DEADLINE_MS`, `REVIEW_DEADLINE_MS` or `ANALYZE_*` (a queue more than about 8 times the workers makes the measurement the longest request), `SHUTDOWN_DEADLINE_MS` follows by itself (unset = the new longest request plus 20 s); raise the pod's grace period to `preStop` + deadline + 40 s. A value you set yourself is 1 s to 600 s, and the service warns at startup when it is below the longest request. `docker stop` kills after 10 s by default: the shipped Compose file sets `stop_grace_period: 240s`, and with plain Docker use `docker stop -t 240` ([docker.md](docker.md)).

## Logs

The service writes one JSON object per line to standard output (Pino format, through Fastify). Collect it with your platform: `docker compose logs`, `kubectl logs`.

Every line has `level` (30 info, 40 warn, 50 error), `time` (milliseconds since 1970), `pid` and `hostname`. Lines about a request carry `reqId`, which is always an id the server generated (a UUID). The same id is in the response header `X-Request-Id`, in the error body as `request_id`, and in the audit record. It is the thread to pull when someone reports a problem. An `X-Request-Id` the caller sends (8 to 64 characters of `A-Za-z0-9._:-`) is not used as the id: it is echoed in the response header `X-Client-Request-Id` and as `error.client_request_id` in error bodies, and appears as `client_id` in the request line's `req` object and as `client_request_id` in the audit record, so your own logs can be matched to ours but nobody can file a record under an id of their choosing.

| Message | Level | Fields |
|---|---|---|
| `backscatter-api listening` | info | `version`, `environment`, `auth`, `ai`, `persist` |
| `incoming request` | info | `req.method`, `req.url` (path only, no query string), `req.id` |
| `request completed` | info | `res.statusCode`, `responseTime` (ms) |
| `trace analyzed` | info | `trace` (id), `size` (bytes), `reused` |
| `ask answered` | info | `trace`, `deterministic`, `fallback`, `disagreement`, `steps`, `ms` |
| `review answered` | info | `trace`, `status`, `count`, `dropped`, `ms` |
| `audit write failed: the record went to standard output; the next write tries again` | error | `audit_error.message`, `audit_error.code`, `consecutive_failures`, `failed_writes` (at most one per 30 s while it keeps failing) |
| `Audit log: ...` | info | once at startup: where the audit log goes and which failure policy is in force (`AUDIT_REQUIRED`) |
| `audit file reopened` / `audit file could not be reopened: ...` | info / error | after `SIGHUP` |
| `shutting down`, `shutdown deadline reached ...`, `shutdown complete` | info / warn / info | `sig`, `deadline_ms`; `aborted`; `clean`, `aborted`, `ms` |
| `gate sign-in rejected` | warn | `reason` (plain words, never the token), `present` |
| `security.txt Expires is under 30 days away or past...` | warn | `expires` |
| `unhandled error` | error | `err.name`, `err.message` (cleaned), `err.stack` |
| `mcp request failed` | error | `err.message` (cleaned) |

What the service log never holds: file names, text read from `.sor` files, notes, API keys, tokens, cookies, or client IP addresses (the audit log holds the address of a write and of a refusal, see below). `Authorization`, `X-API-Key`, cookies and the gate's token headers are redacted. The service does not rotate or ship its own log; your platform does.

`LOG_LEVEL=warn` or higher hides the request lines. It does not touch the audit log: audit records are not written through the service logger (see below), so `LOG_LEVEL=silent` still leaves every audit record. (`LOG_LEVEL=silent` or `fatal` does hide the `audit write failed` error line; the failure is still counted and the record still goes to standard output.)

## The audit log

The audit log is the record of who did what to which trace, and of who was refused. It is written whatever `LOG_LEVEL` says. Set `AUDIT_LOG` to a file path to get it as a file of its own. Without it the records go to standard output as JSON lines, each starting with `"log":"audit"` so a collector can pick them out of the service log (`jq 'select(.log=="audit")'`).

One JSON object per line, written when the action happens:

| Field | Meaning |
|---|---|
| `log` | Standard output only: always `audit` |
| `ts` | UTC time, ISO 8601 |
| `action` | `upload`, `ask`, `review`, `delete`, `label`, `event_add`, `event_remove`, `expected_length`, `export`, `compare`, `cable`, `mcp_tool`, `terms_accept`, `refused`, `audit_recovered`; with a database also `people_list`, `person_status` and `erase` (an administrator's look at the people list and account changes) |
| `key_id` | Who: `k` plus 10 hex characters for an API key, an account id behind a sign-in gate, `anon` in the no-key modes. Never the key. Absent on a refusal that happened before the caller was known |
| `user` | Behind a gate only: the account's email as the signed token states it |
| `request_id` | The request's id, always generated by the server (see Logs) |
| `client_request_id` | The `X-Request-Id` the caller sent, when it matches the id pattern. Kept apart so it cannot stand in for `request_id` |
| `ip` | The client's address (`TRUST_PROXY` decides which hop it is). On `refused` records and on writes: `upload`, `delete`, `label`, `event_add`, `event_remove`, `expected_length`, `person_status`, `erase`. Not on the other records |
| `trace_id`, `trace_sha` | The trace (16 hex characters) and its full SHA-256, where the action concerns one |
| `event_id`, `display_m` | `event_id`: `ask`, `label`, `event_add`, `event_remove`, `mcp_tool`, the event. `display_m`: `ask` and `mcp_tool` only, the event's display distance in meters |
| `source`, `fallback`, `deterministic_only` | `ask`: whether the answer came from code (`deterministic`) or from the model, whether it fell back, and whether the caller asked for the code-only path |
| `role` | `label`: the role set, `cleared`, or `cleared-all` |
| `format` | `export`: `pdf`, `csv`, `sor`, `cable-pdf`, `cable-csv`, `plot-overview` or `plot-ends` |
| `terms_version` | `terms_accept`: the version of the terms of use the person agreed to on the web page (`POST /v1/terms/accept`). The record carries the usual who-fields and no client address; in the no-key modes `key_id` is `anon`, so it says only that someone at a browser agreed |
| `count`, `kinds`, `status` | `review`: how many observations, of which kinds, and the result status. `cable`: `count` is how many traces. `audit_recovered`: `count` is how many records went to standard output meanwhile. `delete` of all of the caller's traces (`DELETE /v1/me/traces`): `count` is how many, and no `trace_id`. `people_list`: `count` is how many rows were shown. `erase`: `count` is how many traces were deleted |
| `person_id`, `account`, `ok`, `status` | `person_status` and `erase`: the account's row id (`principals.id`, a UUID; never its email or name), the status it was given (`active`, `disabled`, `erased`), whether the change was made, and the error code when it was refused (`cannot_change_self`, `person_not_found`, `no_key_owner`, `person_erased`), or `unchanged` when the account already had that status |
| `tool`, `ok` | `mcp_tool`, `compare`, `cable`: which tool (`compare_traces`, `cable_summary` for the REST routes) and whether it succeeded. `compare` also has `trace_id` (the `a` trace) and `source` |
| `route`, `http_status`, `status`, `suppressed`, `left_out` | `refused`: the route pattern the router matched (`POST /v1/traces`, never the raw path), the HTTP status, the error code (`unauthorized`, `signin_required`, `forbidden`, `account_not_allowed`, `cross_site`, `rate_limited`, `not_local`, `not_lan`, `host_not_allowed`, `auth_unavailable`, `audit_unavailable`), or `summary` for the summary record, whose `suppressed` is how many refusals the bound left out in the window and `left_out` the busiest address and reason pairs among them, each with its `count` (see below). Also on `ask` and `review`: `status: "shutting_down"` when shutdown ended it before it answered |
| `launch_m`, `labels_kept`, `events_kept`, `labels_dropped` | `upload` that replaced a trace holding labels or hand-added events: the launch length given, how many labels were kept, the hand-added event ids kept, and each dropped label as `event_id` and `role`. A replace a tool tried and was refused is an `upload` with `ok: false` and `status: "labels_would_be_lost"` and the same fields. Ids and role names only, never the reason text. |
| `audit_degraded` | Standard output only: `true` on a record that the audit file could not take (see below) |

An example, the first two lines of a real run, and a refusal:

```json
{"ts":"2026-11-27T23:59:27.265Z","action":"upload","key_id":"anon","request_id":"7f060d0b-8ee8-404f-a528-140a67790957","ip":"127.0.0.1","trace_id":"d22b697f4a80db24","trace_sha":"d22b697f4a80db24bb916419d9b4327ae6f538777dc9bfbafa0ab52dcac98a21"}
{"ts":"2026-11-27T23:59:35.480Z","action":"ask","key_id":"anon","request_id":"6226aa61-fffb-43a0-aff3-f5525b8da651","trace_id":"d22b697f4a80db24","trace_sha":"d22b697f4a80db24bb916419d9b4327ae6f538777dc9bfbafa0ab52dcac98a21","display_m":50727.9,"source":"deterministic","fallback":false,"event_id":"sor-5"}
{"ts":"2026-11-28T00:03:11.902Z","action":"refused","request_id":"0b1f7c52-93d3-4f6e-8d0c-61d1c9b1d3c5","ip":"203.0.113.9","route":"GET /v1/status","http_status":401,"status":"unauthorized"}
```

Every field is on an allowlist and has a value pattern (`clean()` in `src/http/audit.ts`); a value that does not match is dropped. No file text, file names, notes or model text is ever written to it.

**Refusals.** A 401, a 403, a cross-site request, a 429 and the other refusals from the request pipeline (`not_local`, `not_lan`, `host_not_allowed`, `auth_unavailable`, `audit_unavailable`) each leave a `refused` record, so a password-guessing run or a blocked key shows up. They are bounded so the log is not a way to fill the disk: one record per client address and reason per minute, and at most 20 refusal records per minute in all. A refusal that gets no record of its own is counted per address and reason, and once per window one `refused` record with `"status":"summary"` lists what was left out (it is written when the window has ended, after about a minute, or when the service stops). At the limit that is about 21 lines a minute (a summary is at most about 5 KB; roughly 8 MB a day at worst).

What the summary **guarantees**: `suppressed` is the honest total of refusals left out in the window. `left_out` has at most 50 rows (address, reason, count). Rows go first to pairs whose address got no record of its own in the window (the ones the log would not name otherwise), then to the rest, each ordered by count. So an address that was refused and got no record is named whenever there are 50 or fewer such pairs, however much busier the others are. What it **cannot** do: name more than 50 pairs (past that only the busiest 50 of the hidden ones are named; the rest are only in the total), track more than 1000 distinct address and reason pairs in one window (the rest are only in the total), or name an address that sent no request. An attacker with many addresses can still make the list long; the total then tells you that it happened. The address is the one `TRUST_PROXY` selects, so behind a proxy you did not configure it is the proxy's.

**What is not in it.** Reads (`GET` of a trace, its samples or its status), cursor measurements, grading and shot quality are not audit records. Over MCP only `find_fault`, `describe_event`, `analyze_trace`, `compare_traces` (with the `a` trace as `trace_id`) and `cable_summary` are audited as `mcp_tool`, and `trace_plot` as an `export` with `tool` and the view in `format` (`plot-overview`, `plot-ends`), as `GET /v1/traces/:id/plot.png` is; `grade_trace`, `trace_quality` and `measure_trace` are not. The stdio MCP server and the CLI write none. A refusal that the bound leaves out is only counted, in `suppressed`.

**How the file behaves.**

- It is opened at startup, append-only, with mode `0600`; its folder is created `0700`. A path that cannot be opened stops startup. Keep it on a volume that outlives the container.
- The service never prunes or rotates it.
- **Rotation.** After a rename-based rotation (logrotate's default, `mv audit.log audit.log.1`) send `SIGHUP`: the service closes the file and opens the path again, and says `audit file reopened`. Until then it keeps writing to the renamed file. With logrotate:

  ```
  /var/log/backscatter/audit.jsonl {
    weekly
    rotate 52
    compress
    missingok
    postrotate
      kill -HUP $(pidof node) 2>/dev/null || true
    endscript
  }
  ```

  In Kubernetes, rotate with a sidecar or run `kubectl exec <pod> -- kill -HUP 1`; or ship the file to your collector and let the volume's own retention apply. The service always handles `SIGHUP` (without a handler its default action would end the process); with no `AUDIT_LOG` it does nothing. When standard output is a terminal, `SIGHUP` means the terminal was closed and stops the service like `SIGTERM`. A copy-and-truncate rotation should also be safe because the file is open for append (not tested here).
- **A failed write never fails the action.** If a write fails (disk full, volume gone), the request that triggered it is answered as it would be anyway: the upload or the delete has already happened. The failure is counted, reported once per 30 s on the error log (`audit write failed`), the record is written to standard output marked `"audit_degraded":true` so it is not lost, and the next write reopens the file and tries again. When the file works again its first line is an `audit_recovered` record whose `count` is how many records went to standard output meanwhile.
- **By default the service keeps serving while the file fails.** Every record is on standard output marked `"audit_degraded":true` meanwhile, so there is no silent gap as long as that stream is collected, and each failure is counted and logged. Alert on `audit write failed` or on `audit_degraded` lines. The startup line says `AUDIT_REQUIRED=false`.
- **Standard output that will not take a record.** Without `AUDIT_LOG` (and for the `audit_degraded` copies) a write to standard output that fails (a closed pipe, a pipe nobody reads) drops that record: it is counted and reported as one JSON line on standard error (at most one every 30 s, so the report cannot flood). A pipe that is full costs the service at most 100 ms of waiting, then records are dropped at once for 5 s before it tries again. A reader that stays away loses records; collect standard output.
- **`AUDIT_REQUIRED=true` refuses audited requests instead.** If the file has not taken a write for 30 s, the requests that would write an audit record (uploads, asks, second opinions, grading, deletes, label and event changes, the expected-length change, compare, cable, the report, CSV, labeled `.sor` and picture downloads of a trace, MCP, the page's agreement to the terms) are refused with `503 audit_unavailable` and `Retry-After: 5`, and the file is probed at most every 2 s until it takes a write. Every other route is not refused: the trace list and one trace, its samples and quality, measuring, the status, the limit profiles, the OpenAPI description and `GET /healthz`, for example. Choose it where an action with no record in the file is worse than an outage of uploads and questions (the records still reach standard output either way). It needs `AUDIT_LOG`: without one the service refuses to start and says to set it.
- To find which API key a `key_id` is, compute it from a candidate key (the id is a one-way hash, so this tests a guess, it does not reveal a key):

  ```sh
  printf 'k'; printf 'backscatter-key-id:%s' "$KEY" | shasum -a 256 | cut -c1-10    # sha256sum on Linux
  ```

## Sizing

Nothing here has been load-tested. These are the limits the code enforces and what they imply.

**Memory.** Everything is in one process. Add these up for your settings:

| Part | Size |
|---|---|
| Trace store | Up to `TRACE_MAX_MB` (default 512). It counts each file's bytes, its sample array and 4 KiB. The analysis objects are not counted, so real use is higher. |
| Analysis worker threads | `ANALYZE_WORKERS` (default 2), each capped at 512 MB of old-generation heap plus 64 MB young. A cable batch copies its fibers' analyses and samples into one of them for the batch's time: at most what the store holds. |
| Measure worker threads | As many as `ANALYZE_WORKERS` (default 2), each capped at 64 MB of old-generation heap plus 16 MB young (`MEASURE_WORKER_HEAP` in `src/tools/measure-pool.ts`), plus its sample cache: at most 32 traces and 32 MB of samples (`MEASURE_CACHE` in `src/tools/measure-job.ts`; it holds only the numbers the tools read, so the count is the memory), one trace's samples on their way in (at most 4 MB, the largest file the parser accepts), and the working arrays of the one tool it runs, outside the heap caps: measured at most 68.5 MB (a section over a whole 1,048,576-sample trace; 35.5 MB for an event, under 2 MB for the others). About 185 MB a worker, 370 MB for two. The heap itself measured under 11 MB in use with a full cache (26 MB from source with the tsx loader). |
| Request bodies being received | At most `BODY_IN_FLIGHT` (default 8) uploads of `MAX_UPLOAD_MB` at once in all, `BODY_IN_FLIGHT_PER_KEY` (2) per key: 160 MB by default, counted from `Content-Length` before a body is read, on every route (a body without one counts at its route's limit; a chunked `POST /mcp` reserves 64 KB first and more as it arrives); beyond it `503 uploads_busy` or `429 too_many_uploads`, and the connection is closed. A body of at most 64 KB passes a spent total but counts against its key, so on top of the 160 MB each key adds at most `BODY_IN_FLIGHT_PER_KEY` x `MAX_UPLOAD_MB` (40 MB) of small bodies, and in all one key never holds more than that on every route together. A counted body that sends nothing, or less than `BODY_MIN_KB_PER_S` (16 KB a second) on average, over the last `BODY_STALL_MS` (30 s) is dropped (`408 body_stalled`), so a body that trickles in cannot hold its share either. Every other route takes at most 1 MB, and JSON on the upload routes at most 64 KB. |
| The main process | Node itself, the page, 32 cached trace pictures, rate-limit state, and a body while it is parsed (a JSON body about twice its size for a moment). |

With the defaults those caps add up to 2450 MB (a 512 MB store, two analysis workers at 576 MB, two measure workers at 185 MB, 160 MB of uploads being received (small bodies of 64 KB or less come on top: at most 40 MB per key that sends them, a few MB in practice), 256 MB for the main process); `docker-compose.yml` sets a 3 GiB limit to hold that (it was 1 GiB, below the worst case). The EKS template has a 2.5 GiB limit and an example `TRACE_MAX_MB` of 256 so that the store, the four workers' heaps, caches and working arrays, the request bodies being received and an allowance for the main process add up to 2194 MB, with 366 MB left for memory outside the V8 heaps (the table is in [eks.md](eks.md#memory-budget)). Whether a real workload reaches the limit depends on file sizes. If you need a smaller limit, lower `TRACE_MAX_MB`, `ANALYZE_WORKERS` and `BODY_IN_FLIGHT` (with `TRACE_MAX_MB=64`, `ANALYZE_WORKERS=1` and `BODY_IN_FLIGHT=4` the caps add up to about 1.2 GB: 64 + 576 + 185 + 80 + 256 MB); if you raise `MAX_UPLOAD_MB`, `BODY_IN_FLIGHT` or `ANALYZE_WORKERS` (which adds an analysis worker and a measure worker each), raise the limit. A process killed for memory loses every in-memory trace; without `PERSIST_DIR` that is all of them, with it the traces on disk come back after the restart.

**CPU.** Parsing and analysis run in the analysis worker threads, one file per thread, and the cursor measurements (`POST /v1/traces/:id/measure`, the MCP `measure_trace` tool) in the measure worker threads, one tool per thread at a time. The cable batch (`POST /v1/cable`, the cable files, MCP `cable_summary`) is worked out in an analysis worker too, as one job with a file's timeout and caps. Routes, the deterministic answer, a single fiber's grade, rendering the reports and the web page run on the main thread; the measurements on the samples inside them (the possible-gainer readings of a fault answer, a hand-added event, the second opinion's losses) run in the measure worker threads too. A tool spends at most 1,400 M work units (about 1.45 s on a 2024 laptop) and is stopped at 7 s (`measure_timeout`); a tool on a real instrument's file needs well under a second. Give the process at least `ANALYZE_WORKERS` plus one core to avoid the analysis and the main thread competing; with both pools busy, up to twice `ANALYZE_WORKERS` threads compute at once (on 3 cores a heavy tool then takes about 2.4 s, still under its timeout). `GET /healthz` stays fast meanwhile: during a burst of 8 uploads and 6 eight-tool measurements from four keys its latency was 0.6 ms median and 3.8 ms at most over 345 probes, against the probes' 3 s timeout (measured in process on a laptop with more cores than the pod, so not under a CPU limit).

**Concurrency.** At most `ANALYZE_WORKERS` files are analyzed at once, `ANALYZE_QUEUE` (16) wait, and one key may have `ANALYZE_PER_KEY` (4) in flight and `ANALYZE_WORKERS - 1` running (at least 1; every worker in the no-key modes, where everyone is one owner). Cable batches and reloads of persisted traces share these limits. Beyond these the caller gets `429 too_many_analyses` or `503 analyzer_busy` with `Retry-After`. The measure pool has limits of its own, on its own workers (so uploads and measurements never wait for each other), counted in tools, the unit of work: `3 x ANALYZE_QUEUE` (48) tools wait, one key may have `5 x ANALYZE_PER_KEY` (20) in flight (four of the page's 5-tool readouts, two full 8-tool requests), answered `503 measure_busy` and `429 too_many_measurements`, and a request's tools are queued all or none. One key runs at most `ANALYZE_WORKERS - 1` tools at once (at least 1), and the workers take turns between keys every tool: with two keys each flooding full 8-tool requests on the heaviest file, a third key's light request waited 2.6 s (two tools; it was 29 s when the unit was the request). A key also spends measurement work from a budget (`MEASURE_WORK` in `src/config.ts`: 40,000 M work units a minute, 120,000 M saved; `429 rate_limited` with the `Retry-After` it names): a request is let in while the key has work left and each tool pays what it counted, so what it spends follows the work, not the number of requests. A request's tools wait at most `7 s x ceil(queue / ANALYZE_WORKERS)` (168 s by default) for a worker: past that deadline the ones not started answer `measure_busy` entries, so no measurement request lasts longer than 175 s however many keys take turns between its tools; and the tools not started of a request whose client closed the connection leave the queue at once. In the no-key modes (`local`, `lan`, `disabled`) everyone is one owner, and the CLI and the stdio MCP server are one person, so there is no per-key cap, no work budget, every worker may run, and the turns are by request: with one heavy request running, five light ones from other people all answered in 1.3 s (before: three waited 18 s and two were refused). Each key is also limited by `RATE_LIMIT_PER_MIN` and `RATE_LIMIT_BURST`. Asks are limited by `ASK_MAX_CONCURRENT` (4) and `ASK_MAX_PER_KEY` (2); each can hold a connection for up to `AGENT_DEADLINE_MS`.

**Disk, only with `PERSIST_DIR`.** Each trace is its `.sor` file plus a small metadata file (about 0.4 KB for a trace without labels). `TRACE_MAX` limits memory, not disk. Disk per owner is bounded by `TRACE_MAX_PER_KEY` files, so the worst case is owners times `TRACE_MAX_PER_KEY` times `MAX_UPLOAD_MB` (200 times 20 MB is 4 GB for one owner), and a sweep every minute removes expired traces. The sample files in `test/fixtures/sor/` are 25 KB to 240 KB, so that worst case is a ceiling far above them.

**Disk with `DATABASE_URL` (`BLOB_DIR`).** Each trace is its `.sor` file under `BLOB_DIR`, stored once however many traces of the organization use the same bytes; the rows are in the database. One person or key keeps at most `TRACE_QUOTA_PER_PERSON` traces (2000) and `TRACE_BYTES_PER_PERSON` bytes of files (2 GiB), and an upload past either is refused with `409 quota_exceeded`, so the worst case is the number of people times 2 GiB (with `TRACE_BYTES_PER_PERSON=0`, people times 2000 x `MAX_UPLOAD_MB`, 40 GB each). Size the volume for the people you expect, not for that ceiling, and watch its free space: when it fills, uploads get `507 storage_full` (reads and deletes go on). Expired traces and files no trace uses are removed by the retention sweep every 10 minutes. One `BLOB_DIR` goes with one database: back them up and restore them together, to the same point. A database restored to an earlier point, or a copy of it (a clone, a disaster-recovery drill) started on the same `BLOB_DIR`, has no row for the files uploaded since, and its retention sweep removes those files after an hour; the traces then read as absent if the newer database comes back. Give a copy its own copy of the folder.

**After a restart with `PERSIST_DIR`, or an eviction from memory.** A trace on disk and not in memory is analyzed again, in the analysis worker pool, the first time it is read: under the same timeout, queue and per-key cap as an upload (`422 analysis_timeout`, `503 analyzer_busy`, `429 too_many_analyses` with `Retry-After`), and two reads of one trace at once share one analysis. The main thread only reads the file and checks its SHA-256. A burst of reads of many persisted traces right after a restart is slower than normal reads and waits its turn in the pool. A file the analysis cannot read reads as absent (`404`), as before.

## Key rotation

| Secret | How to rotate | Effect |
|---|---|---|
| `API_KEYS` | Generate a new key (`openssl rand -hex 24`). Add it to the list beside the old one, restart, move clients over, remove the old key, restart. Keys are read once at startup. | A trace belongs to the key that uploaded it, so the new key does not see the old key's traces. In-memory traces are lost at each restart. With `PERSIST_DIR` its traces are removed when they expire; the empty folder, named by the key id, stays. |
| `ANTHROPIC_API_KEY`, `BEDROCK_API_KEY` (or their `_FILE` files) | Replace the value or the mounted file, restart. Short-term Bedrock keys expire on their own; replace them before then. | The key is never logged or returned. A wrong key shows as answers with `fallback: true` and a `fallbackReason`, because a failed model call falls back to the code's answer. |
| Entra client secret (the ALB's OIDC client, [eks.md](eks.md)) | Create a new secret in Entra, update `oidc.env`, run `./deploy.sh apply`. | The ALB stops signing people in when the old secret expires, so put its expiry in a calendar. |
| The gate's signing keys (ALB, Cloudflare, IAP, Entra, Google) | Nothing to do. The service fetches the vendor's public keys itself, caches them, and refetches at most every 30 s for an unknown key id. | If the keys cannot be fetched and none are cached, sign-in answers `503 auth_unavailable`. Check that the service can reach the vendor's key address. |

To remove a person from a gate-based deployment, remove them in the identity provider (for example the Entra group); the service has no list of people of its own except the optional `AUTH_ALLOWED_DOMAINS` and `AUTH_ALLOWED_EMAILS`.

## Upgrade and rollback

There is no written compatibility or deprecation policy yet. Versions are numbered like semantic versions, but features have shipped in patch releases (2.3.1 and 2.3.2), so read the [changelog](../CHANGELOG.md) before every upgrade and pin the version you run.

**Before:**

1. Read the changelog entries between your version and the new one, especially "Changed".
2. Keep the image you run now: `docker tag backscatter-api:local backscatter-api:previous` (Compose) or note the previous `IMAGE_TAG` (EKS; the ECR repository `deploy.sh` creates has immutable tags, so the old image is still there; check this on a repository that already existed).
3. Know that a restart empties the in-memory store. Pick a quiet time and tell people to re-upload, unless `PERSIST_DIR` is set.

**Docker Compose:**

```sh
git fetch --tags && git checkout v2.4.1        # the version you want
docker compose up -d --build --wait
docker compose exec backscatter-api node -p 'require("/app/package.json").version'
```

The last line prints the version that runs. It needs no key and no sign-in.

**If `git checkout` refuses** because your changes to `docker-compose.yml` would be overwritten: see them with `git diff docker-compose.yml` and write them into a file of your own, `docker-compose.override.yml` ([docker.md](docker.md#keep-traces-on-disk) has the one for `PERSIST_DIR`). Then `git checkout -- docker-compose.yml`, which throws the changes in the old file away, and start again.

**EKS:** change the code or `IMAGE_TAG`, run `./deploy.sh image` and then `./deploy.sh apply` ([eks.md](eks.md#updating)). The Deployment replaces its one pod with the `Recreate` strategy: the old pod stops first (up to 270 s, see [eks.md](eks.md#shutdown)), then the new one mounts the trace volume and must pass `/healthz`. There is a gap with no pod behind the load balancer on every rollout. Traces are on the volume, so they survive; the first rollout onto this volume starts empty ([eks.md](eks.md#upgrading-a-deployment-that-has-no-trace-volume)).

**The service refuses to start on a bad setting.** A new version can add or tighten a setting (for example, `RATE_LIMIT_BURST` must be at least 6 since 2.3.1). It prints `Invalid configuration:` with every problem and exits with status 2. Under `restart: unless-stopped` that shows as a restart loop; read `docker compose logs` for the message.

**Rollback:**

- Compose: `docker tag backscatter-api:previous backscatter-api:local`, then `docker compose up -d --no-build`.
- EKS: set `IMAGE_TAG` in `site.env` to the previous tag and run `./deploy.sh apply`. The Deployment also keeps its last three revisions (`kubectl -n backscatter rollout undo deploy/backscatter-api`).
- The EKS commands above were not run for this page; rehearse once before you rely on them.
- Persisted traces: a new version analyzes a persisted file again when it reads it, so an upgrade brings the new analysis to old traces.

**Things that bit past upgrades.** Since 2.3.1 the image runs as user `bsapi` (uid 10001); 2.3.0 ran as uid 1000. A `PERSIST_DIR` volume written by the older image must be made owned by 10001 ([docker.md](docker.md#keep-traces-on-disk) has the command); since 2.4.1 the service does not start until it is. `TRACE_MAX_PER_KEY` went from 50 to 200 in 2.3.1.

## Before a release

Run these in order from a clean checkout on Node 26 (the version the image ships; CI also runs the checks on Node 22, the minimum). Each must pass; stop at the first that does not. The CI workflow (`.github/workflows/ci.yml`) runs most of them on each change, at the per-change thresholds; this list adds the release thresholds and the records kept with a release.

1. `npm ci`, then `npm run typecheck` and `npm run lint`.
2. `npm test` (or `npm run test:main` and then `npm run test:timing`: four files check wall-clock budgets, rerun them alone if one fails on a loaded machine).
3. `npm run build && node dist/src/cli.js eval baseline`: the accuracy gate. Bar: 39/44 or better, every miss flagged "Possible gainer".
4. `npm audit --omit=dev --audit-level=high`.
5. `docker build -t backscatter-api:<version> .`, then record what it carries and keep the three files with the release:
   - `docker run --rm --entrypoint cat backscatter-api:<version> /app/sbom.cdx.json > sbom.cdx.json` (the npm packages);
   - `docker run --rm --entrypoint apk backscatter-api:<version> info -v | sort > os-packages.txt` (the OS packages; the three busybox ones float to the newest on Alpine 3.25 at build time, so this is where a release says which ones it shipped);
   - `docker run --rm --entrypoint node backscatter-api:<version> -p "process.versions.node + ' openssl ' + process.versions.openssl + ' zlib ' + process.versions.zlib" > node-bundled.txt` (the OpenSSL and zlib inside Node, which Trivy does not assess).
6. `npm run scan -- --release backscatter-api:<version>`. It fails when Trivy is not installed and downloads its vulnerability database on first use. What it gates:
   - the repository: HIGH and CRITICAL vulnerabilities in the lockfile's packages, and any secret or misconfiguration at any severity;
   - the image: every vulnerability that has a published fix, at any severity (`--ignore-unfixed`), and any secret at any severity.
   The per-change run (`npm run scan -- <image>`, which the CI `docker` job runs) gates only HIGH and CRITICAL vulnerabilities in the image, so a medium finding in the base image stays out of unrelated commits and is cleared here.
7. Move `SECURITY_TXT_EXPIRES` forward if it is under about two months away (see below), and read the [changelog](../CHANGELOG.md).

## Renewing `security.txt` every year

`/.well-known/security.txt` (RFC 9116) tells security researchers whom to contact. It is public by design and carries an `Expires` date, which is a constant in the source: `SECURITY_TXT_EXPIRES` in `src/web/security-txt.ts`. It is currently `2027-10-30`.

The service does not renew it. The reminders are:

- the service logs a warning at startup when `Expires` is under 30 days away or past;
- `npm test` fails (`test/security-txt.test.ts`) from 30 days before, and also fails if the date is more than a year away (RFC 9116 asks for less than a year).

The CI workflow runs that test on each pull request and push to `master` (Dependabot's daily pull requests count), but a repository with no pull requests or pushes gets no run. Put a yearly reminder in a calendar about a month before the date.

To renew: edit `SECURITY_TXT_EXPIRES` to a date less than a year ahead, run `npm test`, then build and deploy the new version. If the contact address changes, change `SECURITY_CONTACT` in the same file and the matching text in the page's Legal dialog (`test/security-txt.test.ts` checks they agree).

## Troubleshooting

Every error is JSON: `{"error": {"code", "message", "request_id"}}`, and validation errors add `issues`. The `code` is stable, the `message` is plain language. Quote the `request_id` and search the logs for it. Every `429` and `503` carries a `Retry-After` header (seconds).

| Code | HTTP | Meaning | What to do |
|---|---|---|---|
| `invalid_request` | 400 | A field is missing, the wrong type or out of range, or the id in the URL is not 16 hex characters. The message names the fields. | Fix the request. Check [api.md](api.md). |
| `invalid_json` | 400 | The body is not valid JSON. | Send valid JSON with `content-type: application/json`. |
| `bad_request` | 400 | Another malformed request. | Read the message. |
| `missing_file` | 400 | A multipart upload has no `file` field. | Attach the file as `file`. |
| `empty_file` | 400 | The file has no bytes. | Check the file. |
| `too_many_files` | 400 | More than one file in one request. | One file per request. |
| `too_many_parts`, `bad_multipart` | 400 | Too many form fields, or a malformed multipart body. | Send only the documented fields. |
| `invalid_units` | 400 | `units` is not `ft` or `m`. | Use `ft` or `m`. |
| `invalid_label` | 400 | A label breaks a rule: the event is not on the trace, is the OTDR front panel, or the role is not allowed. | Read the message; see [labels.md](labels.md). |
| `invalid_profile` | 400 | The limit profile is unknown or invalid. | `GET /v1/profiles` lists them. |
| `too_many_events` | 400 | More than 100 hand-added events on a trace. | Remove some. |
| `invalid_trace_id`, `invalid_base64`, `unknown_event` | 400 | MCP and agent tool errors only: a bad trace id, bad base64, or an event id not on the trace. | Use the ids the tools returned. |
| `unauthorized` | 401 | No key, or a wrong key. About 10 quick failures from one address get `429`. | Send `Authorization: Bearer <key>` or `X-API-Key`. |
| `signin_required` | 401 | Behind a gate: no valid signed token. The message gives the reason. | Sign in again, or check the gate settings; the log line `gate sign-in rejected` has the reason. |
| `forbidden` | 403 | The key or account lacks the scope the route needs (`read`, `locate`, `ask`, or `admin` under `/v1/admin`). | Use a key with the scope, or change `AUTH_USER_SCOPES`; for `admin`, `AUTH_ADMINS` or `AUTH_ADMIN_ROLE` (docs/auth.md, Roles). |
| `account_not_allowed` | 403 | Signed in, but not in `AUTH_ALLOWED_DOMAINS` or `AUTH_ALLOWED_EMAILS`. | Ask the administrator to add the account. |
| `cross_site` | 403 | A state-changing request from another website's page. | Call the API from a script, or from the page itself. |
| `not_local` | 403 | `AUTH_MODE=local` was reached from outside this computer. | Publish the port on `127.0.0.1` only, or use `proxy` or `apikey`. |
| `not_lan` | 403 | `AUTH_MODE=lan` was reached from a public address. | It serves private addresses only. Do not expose it to the internet. |
| `file_path_disabled` | 403 | MCP `file_path` used without `MCP_FILE_ROOT`, or over HTTP. | Send `sor_base64` or a trace id. |
| `trace_not_found` | 404 | No such trace for this caller. It expired (`TRACE_TTL_MIN`), was deleted, the service restarted without `PERSIST_DIR`, a second instance was reached, or it belongs to another key. The answer is the same for another key's trace, on purpose. | Upload again. |
| `event_not_found` | 404 | No such event on the trace (or no hand-added event with that id). | Use an id from the trace's event table. |
| `file_unavailable` | 404 | stdio MCP: no readable `.sor` file at that path inside `MCP_FILE_ROOT`. | Check the folder and the path. |
| `not_found` | 404 | No such route. | Check the path against [api.md](api.md). |
| (JSON-RPC error) | 405 | `GET` or `DELETE` on `/mcp`; it is stateless. | Use `POST`. |
| `review_unavailable` | 409 | The second opinion is off: needs `AI_PROVIDER=anthropic`, a key and `REVIEW_ENABLED=true`. The message says which is missing. | Turn it on, or ignore it. |
| `labels_would_be_lost` | 409 | `POST /v1/ask` with a file, or MCP `analyze_trace`, stored a file again with another `launch_m` and a label or more on it could not be kept. Nothing was changed. The audit log has an `upload` line with `ok: false` naming the labels. | Upload the file through `POST /v1/traces` or the page (a person's upload keeps what it can and reports the rest in `carried`), or change those labels first. |
| `payload_too_large` | 413 | The file or body is over `MAX_UPLOAD_MB` (or 1 MB for JSON). | Send a smaller file, or raise `MAX_UPLOAD_MB` (at most 200). |
| `unsupported_media_type` | 415 | Wrong `Content-Type`. | `multipart/form-data` with a `file` field, or `application/octet-stream`. |
| `not_sor` | 415 | The bytes do not look like an OTDR `.sor` file. | Use a file saved by the instrument. |
| `host_not_allowed` | 421 | A no-key mode (`local`, `lan`, `disabled`) and the `Host` is not a known name. | Open it by `localhost`, `127.0.0.1`, or a `LAN_HOSTS` name. |
| `unreadable_sor` | 422 | It looks like a `.sor` file but cannot be read. | Re-save from the instrument; report the file if it is valid. |
| `analysis_failed` | 422 | The file was read but analysis failed, or the worker stopped on it. | Try once more. If one file always fails, report the request id. |
| `analysis_timeout` | 422 | Analysis took longer than `ANALYZE_TIMEOUT_MS`. | Try a smaller file, or raise the limit (at most 120000). |
| `measure_timeout` | 422 | One tool took longer than 7 s in its worker (the worker is replaced). In a batch it is that tool's entry; the other tools answer as usual. | Place the windows by hand, or measure a coarser trace. |
| `measure_failed` | 422 | The measure worker stopped on this trace (out of memory, say). In a batch, also the code of one measurement that failed. | Try once more. If one trace always fails, report the request id. |
| `not_same_fiber` | 422 | A comparison between traces whose lengths differ too much to be one fiber. | Pick the shot from the other end of the same fiber ([multi-trace.md](multi-trace.md)). |
| `no_fault`, `no_end` | 422 | The trace has no events and no fiber end, or no end event, so no answer can be built. | Check the shot; re-shoot with a longer range. |
| `span_invalid` | 422 | The span settings (launch end, receive start) do not make sense for this trace. | Read the message; see [pass-fail.md](pass-fail.md). |
| `export_failed` | 422 | The trace cannot be written back as a `.sor` file. | Use the PDF or CSV instead. |
| `rate_limited` | 429 | The request bucket is empty, too many failed sign-ins from one address, or (on a measurement) the key's measurement work budget is spent. | Wait `Retry-After` seconds. See [configuration.md](configuration.md#rate-and-ask-limits). |
| `too_many_asks` | 429 | This key already has `ASK_MAX_PER_KEY` asks running. | Wait for one to finish. |
| `too_many_analyses` | 429 | This key already has `ANALYZE_PER_KEY` files being analyzed. | Wait; the page retries by itself. |
| `too_many_measurements` | 429 | This key already has `5 x ANALYZE_PER_KEY` tools, at least 8 (20 by default), running or waiting (not in the no-key modes). | Wait for them; the page says so and measures again. |
| `internal_error` | 500 | An unexpected failure. (A failed audit write no longer causes one.) | Search the log for the `request_id` (`unhandled error`). |
| `review_failed` | 502 | The AI provider failed on a second opinion. | Try later; check the provider and the key. |
| `auth_unavailable` | 503 | The gate's signing keys cannot be fetched and none are cached. | Check the service's network access to the vendor's key address. |
| `analyzer_busy` | 503 | The analysis queue (`ANALYZE_QUEUE`) is full. | Wait `Retry-After`; raise `ANALYZE_WORKERS` or `ANALYZE_QUEUE` if it is routine. |
| `measure_busy` | 503 | The measure queue (`3 x ANALYZE_QUEUE` tools, at least 8) is full; or, as one tool's entry in a batch, that tool waited past the request's deadline (`7 s x ceil(queue / ANALYZE_WORKERS)`, 168 s by default) or its client closed the connection before it started. | Wait `Retry-After`; raise `ANALYZE_WORKERS` if it is routine. |
| `busy` | 503 | `ASK_MAX_CONCURRENT` asks are running. | Wait `Retry-After`. |
| `shutting_down` | 503 | The service is stopping: a new request, or an ask or review ended at the shutdown deadline. | Send it again; another instance takes it. |
| `audit_unavailable` | 503 | Only with `AUDIT_REQUIRED=true`: the audit file has not taken a write for 30 s, so actions that must be audited are refused. | Check the audit volume (space, mount). The service writes again by itself once the file takes a line. See [the audit log](#the-audit-log). |
| `review_timeout` | 504 | The second opinion took longer than `REVIEW_DEADLINE_MS`. | Try again, or raise the limit (at most 600000). |
| `client_closed` | 499 | The caller went away during a second opinion. It is a log record, not a response anyone receives. | None. |

### Problems with no error code

| What you see | Likely cause | What to do |
|---|---|---|
| Container restarts in a loop; the log says `Invalid configuration:` | A setting is wrong. The service exits with status 2. | Fix the variable the message names ([configuration.md](configuration.md)). |
| `failed to start:` then exit status 1 | A runtime problem such as a busy port or an unwritable `PERSIST_DIR` or `AUDIT_LOG` path. | Read the message; fix the path or port. |
| `/healthz` is fine but uploads fail | `/healthz` checks nothing else; `/healthz?ready=1` adds only the start, the shutdown and the database. | Check the logs and `GET /v1/status`; do an upload. |
| `/healthz?ready=1` answers `503` but `/healthz` answers `200` | The service is starting, shutting down, or cannot reach its database. | The log line `readiness: not ready: ...` says which. For the database, check the network path, the credentials and `DB_SSL`. |
| Traces vanish | TTL passed, the service restarted without `PERSIST_DIR`, or a rollout happened. | Expected. Set `PERSIST_DIR` on a volume if you need them to survive a restart. |
| Answers carry `fallback: true` | The AI step did not finish or disagreed; the code's answer is returned. | Read `fallbackReason`. Fix the key, the network or the model setting. The answer itself is still valid. |
| Audit records are missing | The action is not audited (see above), a rotated file was not reopened (send `SIGHUP`), or the file failed and the records went to standard output marked `audit_degraded` (look for `audit write failed` in the log). | Send `SIGHUP` after a rotation; check the audit volume. `LOG_LEVEL` does not matter. |
| A setting seems ignored | The name is misspelled (unknown names are ignored silently). | Compare it with [configuration.md](configuration.md) and `GET /v1/status`. |

## Suspected exposure of data

Use this when you think data may have been seen by someone who should not have seen it: a key that leaked, a server or volume that was open, a log that went to the wrong place, a customer who says they saw another customer's trace. You do not need proof. Start the steps, and write the time down first.

This is a runbook, not legal advice. The first outside step is telling the customer, because the vendor holds their data and does not own it. Maine's breach law (10 M.R.S. 1348(2), <https://legislature.maine.gov/statutes/10/title10sec1348.html>) is about computerized data that includes "personal information" as section 1347 defines it, which the owner's research reads as a person's name together with a number such as a Social Security, driver's license or account number. It says whoever holds such data it does not own must tell the owner immediately after discovering a breach. An OTDR trace, or a log of account emails and IP addresses, may hold none of that, so the statute may not apply to a given incident. Tell the customer at once anyway: it is good practice, and customer contracts usually require it. Do not wait to settle whether the law applies. Tell the customer what you know now. Anything beyond that notice (to people, to the state, to anyone else) is for the customer and a lawyer to decide with you; do not send it first ([vendor-checklist.md](vendor-checklist.md)).

### 1. Contain

Do these first, in this order. Each takes minutes.

1. **Save the evidence first, before any key is rotated or anything restarts.** Copy the audit log file (`AUDIT_LOG`) and the service log somewhere safe. If the audit records went to standard output, copy that output from your platform (`docker compose logs`, `kubectl logs`). Then, for each key that might be involved, save the list of traces it holds: `curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:8080/v1/traces > traces-<key id>.json`. Without `PERSIST_DIR`, a restart empties the in-memory traces, and once a key is replaced the old key can no longer list them, so this is the only chance to see what was held. The audit log keeps the `trace_id` and `trace_sha` of uploads and asks after a restart. With `PERSIST_DIR` the traces come back from disk, but you still cannot list them with a key you removed.
2. **Rotate the API keys** (only after step 1 is saved). With no key to rotate (`AUTH_MODE` `local`, `lan` or `disabled`, where every caller is the same `anon` owner), go to step 4 and cut access. Otherwise put only new keys in `API_KEYS` (or the mounted `API_KEYS_FILE`) and restart, so the old key stops working at once. The usual rotation, with the old key kept beside the new one, is in [Key rotation](#key-rotation); in an incident do not keep the old key. A trace belongs to the key that uploaded it, so the new key does not see the old key's traces; with `PERSIST_DIR` those files stay on disk until they expire.
3. **Rotate the AI provider key.** Replace `ANTHROPIC_API_KEY` or `BEDROCK_API_KEY` (or the mounted file), restart, and revoke the old key in the provider's console, so it cannot be used from anywhere else. Do this even if you think only trace data was exposed: whoever reached the server may have reached the key too.
4. **Cut access.** Whichever applies: stop the service (`docker compose down`), close the port or load-balancer rule, remove the person or group in the identity provider (behind a sign-in gate, see [auth.md](auth.md)), or set `AI_PROVIDER=off` so nothing more goes to a provider. If a server or volume was exposed, change who can reach it before you do anything else to it.
5. **Do not delete traces yet.** Deleting does not undo an exposure, and you need to know what was there. Delete after step 2 below is written down ([data-handling.md](data-handling.md#how-to-delete-a-trace)).

### 2. Work out what was exposed

Use only what the product really keeps. The audit log and the service log are the record; read them for the time window of the incident.

| Where | What it can tell you | What it cannot |
|---|---|---|
| Audit log (`AUDIT_LOG` or standard output, lines marked `"log":"audit"`) | Who: `key_id` (never the key), and the account email behind a gate. From where: the IP address, on writes (`upload`, `delete`, `label`, `event_add`, `event_remove`, `expected_length`) and on refused requests (past a bound, refusals are written as a summary with counts per address and reason, so a flood is not one record each). Which trace: `trace_id` and its SHA-256 (`trace_sha`), the fingerprint of the file. What was done: `ask`, `review`, `export` (with its `format`), `compare`, `cable`, `mcp_tool`, and the event and display distance an ask reported | File text, file names, notes and keys are never in it. Reads of a trace, measurements and grading are not audited, so no record of a read is not proof that nothing was read. An upload sent together with an ask writes no separate `upload` record, only the `ask` record, which names the trace by `trace_id` and carries no IP address. Over MCP the record is `mcp_tool`, also with no address |
| Service log (standard output) | Request time, method, path without the query string, status, the server's request id, the trace id and size at upload | No file text, file names, keys or IP addresses |
| The trace store | Traces still held, by owner. `GET /v1/traces` lists the ids one key holds: use the lists you saved in step 1 of Contain. With `PERSIST_DIR`, each owner has a folder under it | Without `PERSIST_DIR` the memory is gone after a restart, and a removed key cannot list anything |
| The AI provider's account | Calls made with the key, in the provider's own usage records | What the provider kept is set by their terms ([data-handling.md](data-handling.md#retention)) |

Work through these questions and write each answer down, including "not known":

1. **Which keys or accounts?** Take every `key_id` and `user` in the window. To turn a candidate key into its `key_id`, use the command under [The audit log](#the-audit-log). Traces belong to the key that uploaded them, so the exposed keys name the exposed traces.
2. **Which traces?** List the `trace_id` and `trace_sha` of every trace those keys uploaded or were asked about. Match them to the customer by who owns the key.
3. **What was in them?** A trace file carries free text its maker typed: cable and fiber ids, locations, operator names, comments, sometimes ticket numbers ([data-handling.md](data-handling.md#what-a-trace-file-can-contain)). That text is in the file and the stored analysis, not in the logs. Treat every exposed trace as holding all of it. Labels and hand-added events are a person's notes on it.
4. **Was anything exported or sent out?** `export`, `compare` and `cable` records show downloads. `ask` and `review` records mean text went to the AI provider: the note and tool results for an ask, and the pictures plus cleaned file text for a second opinion.
5. **If the logs themselves were exposed:** they hold account emails, IP addresses and trace fingerprints, and no file text or keys. They can also hold text a client chose: the `X-Request-Id` a caller sends (8 to 64 characters from a fixed set) is written to both logs (`client_request_id` in the audit log, `client_id` in the service log). Say all of that to the customer in those words.
6. **Who else?** Any `refused` records from addresses you do not know in the window show attempts. Failed attempts are not an exposure, but they show when it started.

### 3. Tell the customer at once

Send the notice as soon as you know that data of theirs may be involved. Do not wait for the cause or the full list. Say what you know, what you do not know and when you will write again. Phone first if you can, then send the notice in writing, and keep a copy.

Fill-in notice. Every name below is a placeholder.

```text
Subject: Security notice: possible exposure of [CUSTOMER] data in BackScatteR

To: [CUSTOMER CONTACT, ROLE]
From: [VENDOR CONTACT]
Date and time sent: [YYYY-MM-DD HH:MM, time zone]

We found on [DATE AND TIME] that [ONE PLAIN SENTENCE: what happened, for example
"an API key used by your account was copied from a log" or "the service was reachable
without sign-in from [DATE] to [DATE]"].

What is involved, as far as we know now:
- Traces: [NUMBER] OTDR trace files uploaded by [YOUR ACCOUNT OR KEY ID], listed in the
  attached sheet by trace id and SHA-256.
- Text in those files: cable and fiber ids, locations, operator names and comments, as
  typed into the files. We cannot tell which of it is personal.
- Records about your staff: [account emails and IP addresses in our audit log / none].
- Not involved: [for example, API keys were not exposed / we have not found file text in logs].

What we do not know yet: [LIST, for example "whether the files were read"].

What we have done: [for example "rotated all API keys and the AI provider key at HH:MM",
"stopped the service at HH:MM", "closed the open port at HH:MM"].

What we ask of you: [for example "stop using the old key", "tell us who at your end should
receive updates"].

Next update from us: [DATE AND TIME]. You can reach us at [PHONE] or [EMAIL] at any hour.

[VENDOR NAME]
```

### 4. Keep a timeline

Start it when you start step 1 and keep adding to it. Keep it outside this repository; it will hold customer names. One line per event:

| Time (with time zone) | What happened or what you did | Who | Evidence kept (file or log name) |
|---|---|---|---|
| | First sign of the problem | | |
| | Discovered by you | | |
| | Keys rotated | | |
| | Access cut | | |
| | Customer told (by phone, in writing) | | |
| | Next steps as they come | | |

The time you discovered it and the time the customer was told matter most.

### 5. After it is over

1. Find the cause and fix it. If the fix is in the code or the settings, add a test or a check so it cannot come back.
2. Check that everything rotated stays rotated, and that the old keys are revoked at the provider.
3. Delete what is no longer needed ([data-handling.md](data-handling.md#how-to-delete-a-trace)), once the facts in step 2 are written down.
4. Write it up for the customer and for yourself: what happened, when, what was involved, how it was found, what was done, and what changes. Keep the timeline with it.
5. If the incident showed that a page in this repository is wrong (what is logged, what is kept, how long), correct it in the same change.
