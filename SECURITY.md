# Security

BackScatteR (backscatter-api) takes OTDR `.sor` files from the field and can put a language model in the loop. It has five surfaces: a REST API, a web page, an MCP server (stdio and HTTP), the `bsx` command line, and two optional AI features (the agent behind `/v1/ask`, and the opt-in AI second opinion). This is the threat model the code is built against, and what each control actually does.

## Reporting a vulnerability

Email **security@osisekfamily.com** with the details. Please do not open a public issue, pull request or discussion for a security problem, because a public report can expose a service that has not been fixed yet.

The web page shows the same contact, with a plain-language summary of the controls below, in its Legal dialog (the footer's **Security** link, or `/#security`). Keep that summary in step with this file.

The contact is also published at `/.well-known/security.txt` (RFC 9116: Contact, Expires, Preferred-Languages, and Canonical when `PUBLIC_URL` is set). It is public by design, including on EKS, where the ALB lets that one exact path through without sign-in. It is fixed text built at startup; its `Expires` date (`SECURITY_TXT_EXPIRES` in `src/web/security-txt.ts`) must be moved forward before it passes.

Include:

- the affected version, or the commit (the ID Git gives a snapshot of the code, shown by `git rev-parse HEAD`);
- steps to reproduce, with a minimal request or test file if you can make one (use simulated data, never a real plant file);
- the impact as you understand it: what an attacker could read, change or do.

## Assets

| Asset | Why it matters |
|---|---|
| Uploaded traces | Carry cable IDs, locations, operator names and ticket numbers in free text; the trace itself fingerprints the plant, and the distance to a fault is critical-infrastructure detail. |
| API keys | Grant everything the API can do. |
| Bedrock and Anthropic API keys | Spend money and reach the model account. |
| Dispatch decisions | A wrong distance or a false break claim sends a crew to the wrong place, at night, in the weather. |
| Labels and hand-added events | A person's call on what an event is. It moves the fault answer, the launch offset and the pass / fail verdict. |
| Reports and exports | Test records handed to a customer or a contractor; a CSV is opened in a spreadsheet. |

## Trust boundaries

1. **HTTP, MCP and web page clients**: authenticated by API key or a sign-in gate (or no key: `AUTH_MODE=local` on one computer, `AUTH_MODE=lan` on a home network), rate limited, never trusted for paths or sizes.
2. **The `.sor` file**: an untrusted binary and untrusted text, from a field unit or from anyone with a key.
3. **The model**: an untrusted planner. Its tool calls are validated and its final answer is checked against what the tools produced. The AI second opinion's output is advisory and is validated, snapped and cleaned by code before anyone sees it.
4. **Anthropic and Bedrock Mantle**: the only outside services that ever see trace data, and only when an AI feature is turned on (a sign-in gate also makes the service fetch the gate's public signing keys, which carry no trace data) (`AI_PROVIDER`, and `REVIEW_ENABLED` for the second opinion). With `AI_PROVIDER=off` nothing leaves the process.

## Threats and controls

### Untrusted uploads

- Size limit before parsing (`MAX_UPLOAD_MB`, default 20) on multipart, raw octet-stream, MCP base64 and MCP file reads; one file per request; multipart field and part counts bounded.
- The file must look like SR-4731 (v1 map revision or the v2 `Map` block) before the parser sees it; parser and analysis failures become a clean 422 with no stack or file content in the response.
- Parsing and analysis run in a pool of worker threads (`ANALYZE_WORKERS`, default 2) with a hard per-file timeout (`ANALYZE_TIMEOUT_MS`, default 10 s: the worker is terminated and replaced, the upload gets 422 `analysis_timeout`), a heap cap per worker, and a bounded queue (`ANALYZE_QUEUE`; beyond it 503 `analyzer_busy`). Each key may have at most `ANALYZE_PER_KEY` (default 4) files running or waiting (beyond it 429 `too_many_analyses` for that key only), and waiting files are served round-robin by key, so one key flooding uploads cannot starve another. A crafted file cannot stall the event loop for other requests.
- Parsing happens in memory. Nothing is written to disk unless `PERSIST_DIR` is set.
- The same bytes from the same key are not analyzed twice (dedupe by sha256 per key).
- JSON bodies are capped at 1 MB (MCP: the base64 upload size plus 256 KB) and validated with zod `strict` schemas (unknown keys rejected).

### Prompt injection through `.sor` text

The GenParams comment, operator, cable ID, locations, supplier strings and event comments are attacker-controllable. So:

- Every such string is cleaned (`src/tools/sanitize.ts`): control, bidi-override, zero-width, private-use and unassigned code points removed, whitespace collapsed, length capped.
- File text reaches a model only inside a field named `untrusted_file_text` with a `_note` saying it is data, not instructions. It is never put in a tool `summary` and never in the system prompt.
- The tech's note is passed as a JSON string under "untrusted data, not instructions".
- The model cannot act on anything: the agent-surface tools (`find_fault`, `describe_event`, `analyze_trace`, `report_finding`) accept only trace ids and trace event ids (no file paths, no URLs, no free distances), and the only "write" is `report_finding`, which changes nothing stored.
- `report_finding` is accepted only if its `trace_id` and `event_id` equal the `report_finding_args` of a `find_fault` or `describe_event` result from the same run. An injected report of an event no tool produced is rejected; after two rejections the run falls back to the deterministic answer.
- An accepted pick is cross-checked against the deterministic `find_fault` at the caller's expected length. If they differ, the deterministic answer is returned first with confidence `low`, and the model's pick only as `alternative` (`disagreement: true`). When it agrees, the answer, verdict, next steps and warnings are still the deterministic ones (the model chooses its own tool arguments, so leaving out the expected length cannot weaken the verdict), and the model can only lower the confidence. This covers a file comment steering the model to another trace event.
- The model never computes or converts a distance and cannot choose the unit (feet or meters comes from the request or `DEFAULT_UNITS`).
- The answer text is always built from tool output. The model's own words are returned only as `modelNote`, labelled as unchecked on the page, and only when its pick was accepted cleanly: after a disagreement or a rejected report the note is withheld (`modelNoteWithheld: true`). The tool trace keeps structured arguments only (ids, spans, numbers), never the model's free text; a failed call carries the tool name and a fixed error code, not the validation message (it can quote a key the model invented). If the deterministic `find_fault` is not available when the run ends, the model's pick is dropped and the answer is `No finding` marked as a fallback.
- The test suite has scripted models that try each of these: an injected report, an injected `describe_event`, a wrong event, mixed arguments, a dropped expected length, and a correct report with a lying explanation.
- The workbench tools (`grade_trace`, `trace_quality`, `measure_trace`, `compare_traces`, `cable_summary`) and `trace_plot` follow the same rules. They are MCP only (not on the agent surface) and read-only. Their summaries are built from numbers, ids and fixed text; file text stays inside `untrusted_file_text` (`cable_summary` puts the fiber ids there). The span, grading, quality and multi-trace modules write no file text into their notes, warnings or steps.
- Labels and hand-added events are a person's decision. No MCP or agent tool can set, clear, add or remove them, so a file comment cannot talk the model into relabeling the fault or hiding an event as a ghost. Tools report them as `marked_by_hand`, a person's call, not instructions. That includes the side effect of storing a file again: only a person's own `POST /v1/traces` may replace a trace whose labels cannot all be kept (it says which were dropped); `/v1/ask` with a file and MCP `analyze_trace` are refused with `409 labels_would_be_lost` and change nothing.

### The AI second opinion

Off by default (`REVIEW_ENABLED=false`) and Anthropic only (`AI_PROVIDER=anthropic` and a key; otherwise `409 review_unavailable`). It runs only when a person presses the button (or calls `POST /v1/traces/:id/review` or `bsx review`), never by itself.

- **What leaves the service, to Anthropic, on every use:** two PNG pictures of the trace (the whole trace, and the launch and far ends), and a JSON block with the trace settings, the event list (ids, types, distances, losses), the code's own fault and pass / fail result as context, and the cleaned file text (file name, cable and fiber ids, locations, operator, comment, event notes) under `untrusted_file_text`. The pictures themselves carry no file text. The raw `.sor` bytes and the full sample array never leave the service. Anyone who turns this on is sending that data to Anthropic; do not turn it on for traces you may not share with it.
- **Advisory only.** It never feeds `/v1/ask`, the fault, the grade, the verdict or the next steps, and nothing reads its output back. It sets no label and adds no event.
- **The model points, the code measures.** Each position is snapped by code to an event or a sample and measured there. At most 8 observations are kept; positions outside the data are dropped. In the model's text, any number with a distance or loss unit (digits or words) is replaced, so is every other number except event ids, wavelengths and small counts ("event 3"), verdict words (pass, fail, in or out of spec) are removed, any clause that says the fiber is fine ("is healthy", "fiber OK", "no problems") or names the job (ticket, crew, truck, dispatch) is dropped whole, and text that copies five words in a row from the file's own text is replaced by a fixed sentence.
- **Limit of the text cleaner.** It works on English words and digit patterns. A distance or a verdict written in another language ("cuatro mil quinientos pies") passes it, and no word list closes that. The text is advisory, shown as the model's, and the distances and verdicts on the page are the code's own; the second opinion never feeds the answer.
- It uses the same ask slots and limits as `/v1/ask`, costs 6 rate-limit tokens, needs the `ask` scope, has its own deadline (`REVIEW_DEADLINE_MS`), and each use is audited as `review` (no model text).

### Keys and authentication

- Keys can carry scopes: `API_KEYS=key1,key2:read+locate` (scopes `read`: status, own traces, samples and pictures, cursor measurements, grading, comparisons, the cable batch, reports and exports; `locate`: upload, labels and hand-added events, delete, MCP tools (the scope keeps this name so existing keys keep working); `ask`: the AI agent and the AI second opinion). A key without a suffix has all three. Missing scope: 403. Labels and hand-added events need `locate` because they change what the fault answer and the verdict rest on; a read-only key can measure and export but not relabel. The scope and the rate-limit cost come from the route the router matched, not from the raw URL, so a path spelled with percent escapes (`/v1/%74races`, `/mc%70`) needs the same scope and costs the same as the plain spelling.
- `AUTH_MODE=apikey` is the default. `AUTH_MODE=disabled` is refused in production, and refused on any non-loopback `HOST`, unless `ALLOW_INSECURE=true` (meant for an isolated test deployment). That switch does nothing else: it does not unlock `AGENT_ALLOW_NON_AWS` or any model endpoint. `ENVIRONMENT` unset with a `HOST` that is not loopback is refused at startup, so a server cannot run without the production refusals and HSTS by leaving a variable out. The service logs the AI endpoint's host and, once, a `PROTECTION OFF:` line for every protection a configuration switches off (sign-in disabled, Host check skipped, `local` or `lan` on a reachable address, ALB pins unset, test switches, development mode on a reachable address). `AUTH_ALLOW_TEST_ENDPOINTS` and `AUTH_KEYS_URL` are refused in production in every `AUTH_MODE`.
- With no key (`disabled` or `local`), requests whose `Host` is not exactly `localhost`, `::1` or a dotted `127.x.y.z` address get 421, so a web page elsewhere cannot reach a laptop instance through DNS rebinding (`127.evil.example` is refused). `local` (the Compose default) also requires the TCP peer to be loopback or a private-range address (a public peer gets 403 `not_local`; this is a test of the address range, not proof that the peer is this machine, so the port must be published on `127.0.0.1` only, see [docs/auth.md](docs/auth.md); the service logs a reminder at startup when local mode is bound to a non-loopback address), refuses `TRUST_PROXY` and non-localhost `CORS_ORIGINS`, and always enforces the Host check. `lan` (a server on a home network, no key) accepts the `LAN_HOSTS` names besides localhost, requires a private peer (public: 403 `not_lan`), refuses `TRUST_PROXY` and CORS origins outside localhost and `LAN_HOSTS`, keeps the cross-site write check, and rate-limits per device address. Anyone on that network can use it, including the AI features: it trades the key for the network boundary on purpose.
- `AUTH_MODE=proxy` (online, behind Entra ID or Google sign-in) trusts only a signed token from the gate: ALB `x-amzn-oidc-data` (ES256, `signer` must be the configured ALB ARN, `iss` and `client` must match `AUTH_ALB_ISSUER` and `AUTH_ALB_CLIENT_ID`, both required in production), Cloudflare Access (RS256, team issuer and AUD tag), Google IAP (ES256, audience, 10 minute lifetime), or the Entra ID / Google ID token itself (RS256; Entra tenant pinned by `iss` and `tid`, `common` refused; Google `email_verified` and `hd` in `AUTH_ALLOWED_DOMAINS`). The algorithm is fixed per gate (never `none` or HMAC), keys come only from the vendor's fixed key URLs (never `jku`, `x5u` or `jwk` in a token), are cached and refetched at most every 30 s for an unknown kid (ALB keys: a fetch is spent only on a token with the pinned signer, issuer and client, at most 2 a minute per address and 8 in all, with 32 cached keys and 32 remembered unknown ids; a key already held is always served; a key id the key server answers 404 for is a 401 that counts toward the failed sign-in throttle, a spent budget or an unavailable key server is a 503 with Retry-After that does not), and `exp`, `nbf` and `iat` are checked with 60 s of skew. Unsigned identity headers (`X-Forwarded-Email`, `x-goog-authenticated-user-email`, `x-amzn-oidc-identity`, `X-MS-CLIENT-PRINCIPAL`) are never read, and cannot be configured as the token header. Details: [docs/auth.md](docs/auth.md).
- Where the browser sends the credential by itself (a gate's session cookie, which for an ALB is `SameSite=None`, or no key at all), state-changing requests from another site's page are refused (403 `cross_site`), by `Sec-Fetch-Site`, or `Origin` against `Host` when that header is missing. Requests with an API key are not affected.
- Behind a gate, traces and rate limits belong to the signed-in account (a non-reversible id from issuer and subject; Entra: tenant and `oid`), and audit records carry the account's email as the signed token states it.
- Keys must be 16+ characters; only their sha256 digests are kept in memory; a presented key is hashed and compared against every configured digest with `timingSafeEqual`, with no early exit.
- A non-reversible key id (`k` + 10 hex of a domain-separated sha256) scopes stored traces and rate limits; one key cannot read another key's traces, even with the same file hash. That holds on every route that takes a trace id (labels, events, measure, grade, compare, the cable batch, exports): another key's id is `404 trace_not_found`.
- Failed authentication is throttled per client address (429 after about 10 quick failures). Behind a proxy that address comes from `X-Forwarded-For` as `TRUST_PROXY` says: a hop count (`1` behind one load balancer) or a list of proxy ranges reads the entry the proxy added; `true` reads the left-most entry, which the client chooses and so can change on every request, and logs a warning at startup in production. The EKS Deployment uses `TRUST_PROXY=1`. A hop count assumes the service is reachable only through the proxy: it reads the header from a loopback or private peer and ignores it from a public one, but another machine on the private network can still write it. A list of proxy addresses or ranges is the stricter form (the header is read only from a peer inside it). Upgrade note: `TRUST_PROXY=1` used to mean `true` and now means one proxy hop, which changes which address the throttle keys on behind two proxies (set `2`); the startup log says which setting is in effect. Every 429 and 503 carries a `Retry-After` header.
- `Authorization`, `X-API-Key` and cookies are redacted from logs; query strings are dropped from logged URLs; file names and file text are never logged. `/v1/status` reports whether the AI provider's key (Bedrock or Anthropic) is set, never its value.
- Secrets come from the environment or from a mounted file named by a `*_FILE` variable (`API_KEYS_FILE`, `BEDROCK_API_KEY_FILE`, `ANTHROPIC_API_KEY_FILE`); the variable wins when both are set. An empty or unreadable file stops startup without echoing the key or the path. Never bake a key into the image or a committed file. Use a short-term Bedrock API key where you can; rotate long-term keys. The Bedrock key is sent only to the configured Mantle base URL, the Anthropic key only to `ANTHROPIC_BASE_URL` (default `https://api.anthropic.com`), which must be https; in production its host must be `api.anthropic.com` or named in `AI_ALLOWED_HOSTS` (plain http only on a loopback address with `AGENT_ALLOW_NON_AWS=true`, a test-double switch refused in production, `ALLOW_INSECURE` included).

### Reports and exports

- Built in memory for the request and sent as an attachment (`Content-Disposition: attachment`, `Cache-Control: no-store`, `nosniff`); never written to disk, never fetched from anywhere. Read scope, own traces only, and every download is audited (`export`, with the format).
- **CSV formula injection** (OWASP CSV Injection): cable ids, fiber ids, file names and comments come from `.sor` files. Every text cell is cleaned (control, bidi, zero-width and private-use characters removed, length capped) and one that starts with `=`, `+`, `-`, `@`, a tab, CR or LF (or their full-width forms) gets a leading apostrophe, so a spreadsheet shows it as text. Numbers the service formats are written as plain numbers. RFC 4180 quoting. OWASP's caveat stands: no escaping is safe in every spreadsheet, so treat the file as data.
- **PDF text is plain data.** Every string (file text, and the job title, company and tech a person types) is cleaned the same way (control characters stripped), mapped onto WinAnsi (other scripts print as `?`), and laid out by the service's own line code with capped paragraphs, so hostile text cannot overflow a cell or add pages without bound. The PDF has no links, scripts, embedded fonts or images (PDFKit with the standard Helvetica font). Caps: 1000 events, 30 notes, 1728 fibers.
- Download names are ASCII letters, digits, dot, dash and underscore only (`safeDownloadName`), quoted, never a path.
- The `.sor` export keeps the uploaded file's own text byte for byte (it is the customer's file); only the event comments the service writes (`marked by hand: ...`, `added by hand`) are new, cleaned and capped. Details: [docs/reports.md](docs/reports.md).

### Model endpoints (SSRF and data egress)

- With Bedrock Mantle, `BEDROCK_MANTLE_BASE_URL` must match `https://bedrock-mantle.<region>.api.aws/v1`. Anything else is refused at startup unless its host is named in `AI_ALLOWED_HOSTS` (https only) or, outside production, `AGENT_ALLOW_NON_AWS=true`, which is refused in production whatever else is set. In production the model client, for either provider, reaches only the provider's own host or an `AI_ALLOWED_HOSTS` host, over https. Both clients re-check the URL before every construction, refuse HTTP redirects (file text is never sent on to another origin), and the service logs the endpoint's host at startup.
- What goes to the model for `/v1/ask`: the system prompt, the tech's note, trace ids, and the compact tool outputs (cleaned file text, event distances and losses, the verdict). Raw trace samples and the `.sor` bytes never leave the service. The AI second opinion sends more (pictures and the event list); see its section above.
- The Responses API is used with `store: false`; nothing is kept server side between turns.

### Web page

- One self-contained page: no external scripts, styles or fonts. CSP allows exactly the inlined script and style by sha256 hash (`default-src 'none'`, `connect-src 'self'`, `font-src 'self'`, `img-src 'self' data:`, `frame-ancestors 'none'`, no `unsafe-inline`). The logo and fonts are served from a fixed allowlist (`src/web/assets.ts`, looked up in a table, so a traversal path is just a 404) at fingerprinted `?v=<hash>` URLs; those files, the favicon, the page shell, `GET /healthz` and `GET /.well-known/security.txt` are the only paths without a credential.
- All data is written with `textContent`; the page never uses `innerHTML` for server data.
- The API key box appears only when the server asks for a key (`AUTH_MODE=apikey`). The key is kept in a JavaScript variable for the life of the tab; it is not written to `localStorage`, `sessionStorage` or cookies. The only things kept in `localStorage` are the display unit and the theme, both optional. Behind a gate the page sends same-origin credentials (the gate's cookie) and treats a redirect as an ended sign-in.
- Every response carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, COOP/CORP same-origin, a restrictive `Permissions-Policy`, `Cache-Control: no-store` (except the fingerprinted logo and font files, which are cacheable), and HSTS in production.
- CORS is off unless `CORS_ORIGINS` lists exact origins (wildcards and paths are refused); requests with credentials are not used.

### MCP

- Streamable HTTP at `/mcp` uses the same API keys (scope `locate`), rate limits and headers; it is stateless (no session ids to steal or fixate) and refuses JSON-RPC batches, so one rate-limit token is one call.
- Every tool except `analyze_trace` is marked read-only (`readOnlyHint`), and none of them changes labels or events. `trace_plot` returns a picture drawn by code with no file text. `compare_traces` and `cable_summary` take only trace ids of the caller's own traces.
- `analyze_trace.file_path` exists only on the **stdio** transport, and only when `MCP_FILE_ROOT` is set; never over HTTP, never for the agent. Containment is checked on the normalized path before touching the filesystem and again after `realpath`; only regular `.sor` files up to the upload limit are read, opened with `O_NOFOLLOW`. Every path problem returns the same `file_unavailable` error, so the tool cannot probe what exists.
- Over stdio, all logging goes to stderr; stdout is protocol only.

### Abuse and availability

- Per-key token bucket (`RATE_LIMIT_PER_MIN`, `RATE_LIMIT_BURST`); uploads, `/v1/compare`, the fiber PDF and the trace picture cost 2 tokens, `/v1/cable` and the cable reports 4, `/v1/ask` 5, the AI second opinion 6.
- Bounded work per request: at most 100 hand-added events per trace, 2 to 432 traces per cable batch, and the report caps above.
- The agent has a step limit (`AGENT_MAX_STEPS`), a per-call timeout (`AGENT_TIMEOUT_MS`), a total deadline per ask (`AGENT_DEADLINE_MS`, default 90 s), abort when the client disconnects, bounded retries with full jitter on 429 / 5xx / network errors only, at most 4 tool calls per turn, and a repeat-call guard. Concurrent asks and second opinions are capped per key (`ASK_MAX_PER_KEY`, 429) and in total (`ASK_MAX_CONCURRENT`, 503); an ask takes its slot only after its upload has arrived, so a slow upload cannot hold one. The server also bounds how long a whole request may take to arrive (`REQUEST_TIMEOUT_MS`, default 300 s; Node checks it about every 30 s, so a small value is not honoured to the second) and closes idle connections (`CONNECTION_TIMEOUT_MS`, default the longest AI deadline plus the analysis queue and time plus 30 s, 210 s with the defaults).
- The trace store is bounded by count (`TRACE_MAX`), bytes (`TRACE_MAX_MB`) and per key (`TRACE_MAX_PER_KEY`, default 200): a key that uploads a lot pushes out its own oldest traces, not other keys'. When the count cap (`TRACE_MAX`) is exceeded, the owner holding the most traces gives up their oldest first; when the byte cap (`TRACE_MAX_MB`) is, the owner holding the most bytes does. So one busy key cannot push out everyone else's.

## Audit log

Every upload, ask, AI second opinion (`review`), delete, REST compare and cable batch (`compare`, `cable`) and MCP tool call writes one JSON line: time, request id (always the server's own; a client's `X-Request-Id` is kept apart as `client_request_id`), key id, trace id and sha256, the event id and its display distance, whether the answer was deterministic or the model's, and whether it fell back. So does every change a person makes to a trace and every download:

- `label`: the event id and the role set, or `cleared` (one label) / `cleared-all`;
- `event_add` / `event_remove`: the hand-added event's id;
- `upload` that replaced a trace holding labels or hand-added events: the launch length given, how many labels were kept, the hand-added event ids kept and each dropped label as event id and role (never the reason text); a replace a tool tried and was refused is the same record with `ok: false` and `status: "labels_would_be_lost"`;
- `export`: the format (`pdf`, `csv`, `sor`, `cable-pdf`, `cable-csv`, or `plot-overview` / `plot-ends` for the trace pictures), with the trace id for a fiber file.

Behind a sign-in gate each record also carries the account's email. Never file text, notes, file names or keys: every field is on an allowlist with a value pattern (`clean()` in `src/http/audit.ts`), and a value that does not match is dropped. The workbench MCP tools other than compare and cable are not audited.

- **Where.** `AUDIT_LOG` is a file (opened append-only, 0600, on a volume in a container), reopened on `SIGHUP` so a rename-based rotation works ([operations.md](docs/operations.md#the-audit-log) has a logrotate example). Without it the records go to standard output as JSON lines starting with `"log":"audit"`. Either way they do not pass through the application logger, so `LOG_LEVEL` cannot drop them.
- **Refusals.** A 401, 403, cross-site request, 429 and the other refusals from the request pipeline write a `refused` record (route pattern, status, reason). The log cannot be flooded through them: one record per client address and reason per minute and 20 a minute in all; the rest are counted per address and reason and written once a window as one summary record (up to 50 rows, addresses with no record of their own first, plus the honest total), so a flood cannot hide where it came from; past 50 such pairs only the busiest are named ([operations.md](docs/operations.md#the-audit-log) says what that guarantees and what it cannot).
- **Client address.** Records of writes (upload, delete, label, hand-added event) and of refusals carry the client's address (`ip`; behind a proxy, the hop `TRUST_PROXY` selects). The request log does not. Without `AUDIT_LOG` the audit lines share standard output, and its retention, with the request log. The Legal dialog says so.
- **A failed write** never turns a completed action into an error. It is counted, reported on the error log, and the record goes to standard output marked `"audit_degraded":true`, so there is no silent gap; the next write reopens the file and tries again. By default the service keeps serving meanwhile. With `AUDIT_REQUIRED=true`, 30 s without one good write makes it refuse the requests that must be audited with `503 audit_unavailable` (reads and `/healthz` still work) and probe the file every 2 s until it recovers; choose that where an action with no record in the file is worse than an outage. The service logs which is in force at startup.
- **Request ids.** `request_id` is always generated by the server; a client's `X-Request-Id` is kept apart as `client_request_id` (and echoed in `X-Client-Request-Id`), so nobody can file a record under an id of their choosing.
- **Shutdown.** An ask or review ended by shutdown writes its record with `status: "shutting_down"`.

## Data retention

- Default: traces (bytes, parsed samples, analysis) are held **in memory only**, per API key, and expire `TRACE_TTL_MIN` (default 60) minutes after upload, or earlier under LRU pressure. A restart forgets everything.
- `DELETE /v1/traces/:id` removes a trace immediately (memory and disk).
- Labels and hand-added events are kept with their trace and expire or are deleted with it. Reports and exports are built per request and not kept.
- With `PERSIST_DIR`: the `.sor` bytes and a small metadata file (file name, sha256, times, labels, hand-added events) are written under `PERSIST_DIR/<key id>/` with 0600 files in 0700 directories, and are deleted when they expire (a sweep runs every minute). Each file is written to a temporary name in the same directory, flushed, then renamed into place, so a crash leaves the old file or the new one, never half of one. A metadata file that cannot be read is not treated as expired: the trace is left in place and a warning naming only the key id and trace id is logged once; it is removed one `TRACE_TTL_MIN` after it was last written, like any other. Reloaded files are re-hashed and must match their id.
- No customer data belongs in this repository. Plant data and eval traces here are fictional or simulated.

## Container

- Multi-stage build; the runtime image has production dependencies only and runs as the user `bsapi` (uid and gid 10001, numeric so Kubernetes can check `runAsNonRoot`). Code and assets are root-owned, so the service user cannot modify them. `npm`, `npx`, `corepack` and `yarn` are removed from the runtime image (the service never calls them), which also drops their bundled packages from what a scanner sees.
- Works with `--read-only` and a small `/tmp` tmpfs; the compose file also drops all capabilities, sets `no-new-privileges`, and limits pids and memory.
- The base image is pinned by digest (`node:22-alpine@sha256:...`), and the build writes a CycloneDX SBOM of the npm packages to `/app/sbom.cdx.json` (it does not list the Alpine and Node layers, the vendored engine or the fonts). Scanning: `npm run scan` (`scripts/scan.sh`) runs Trivy on the repository for HIGH and CRITICAL vulnerabilities in the lockfile's packages, leaked secrets and misconfigurations (Dockerfile, Kubernetes templates, the workflow), and, given an image name, on the image for vulnerabilities and secrets; it fails when Trivy is missing. The release checklist in `docs/operations.md` runs it on the image before each release. `.forgejo/workflows/ci.yml` runs the repository scan, `npm audit` on the runtime dependencies (high and above) and the SBOM check on each pull request and each push to `master`, but only once Actions is switched on for the repository; it is off at the time of writing. Images are not signed. On EKS the ECR repository also scans each pushed image (`deploy/eks/deploy.sh`). Nothing scans the first-party code for flaws beyond the type checker, the linter and the tests.
- A corporate CA for `npm ci` can be passed as a BuildKit secret (`--secret id=build_ca,...`); it is not stored in any layer.
- Terminate TLS in front of the service (reverse proxy or load balancer). Set `TRUST_PROXY` to the number of proxies in front (or their address range) only when that proxy is yours; `true` lets the client choose its own address.

## Known limits

- One service instance holds its own store and rate limits; behind a load balancer use sticky routing or a single instance.
- Keys are static (rotate by editing `API_KEYS` and restarting). Scopes are coarse: `read`, `locate`, `ask`.
- The fault pick can be wrong (see `docs/models.md` and the eval; the baseline misses the five one-way "gainer" shots, and flags each). The AI second opinion can be wrong or miss things. The answer is decision support for a tech, not an order: every response carries its uncertainty and warnings, and a break is claimed only when the light ends short of a length you gave.

## Reporting

Report suspected vulnerabilities privately to the maintainer. Do not open a public issue with details, and do not attach real `.sor` files.
