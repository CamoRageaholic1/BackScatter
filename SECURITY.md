# Security

backscatter-api takes files from the field, reads as-built plant data, and can put a language model in the loop. This is the threat model the code is built against, and what each control actually does.

## Reporting a vulnerability

Email **security@osisekfamily.com** with the details. Please do not open a public issue, pull request or discussion for a security problem, because a public report can expose a service that has not been fixed yet.

Include:

- the affected version, or the commit (the ID Git gives a snapshot of the code, shown by `git rev-parse HEAD`);
- steps to reproduce, with a minimal request or test file if you can make one (use simulated data, never a real plant file);
- the impact as you understand it: what an attacker could read, change or do.

## Assets

| Asset | Why it matters |
|---|---|
| As-built routes (poles, splice cases, cabinets, footage) | Critical-infrastructure detail. Exposure helps anyone who wants to cut or tap a route. |
| Uploaded traces | Carry cable IDs, locations, operator names and ticket numbers in free text; the trace itself fingerprints the plant. |
| API keys | Grant everything the API can do. |
| Bedrock API key | Spends money and reaches the model account. |
| Dispatch decisions | A wrong span sends a crew to the wrong place, at night, in the weather. |
| Labels and hand-added events | A person's call on what an event is. It moves the fault answer, the launch offset, the calibration and the pass / fail verdict. |
| Reports and exports | Test records handed to a customer or a contractor; a CSV is opened in a spreadsheet. |

## Trust boundaries

1. **HTTP and MCP clients**: authenticated by API key, rate limited, never trusted for paths or sizes.
2. **The `.sor` file**: an untrusted binary and untrusted text, from a field unit or from anyone with a key.
3. **The model**: an untrusted planner. Its tool calls are validated and its final answer is checked against what the tools produced.
4. **Plant providers**: trusted configuration, but provider errors never crash the service. VETRO is read-only: the v3 client can call only the documented read endpoints (an allowlist checked before any request is built), and the declarative adapter stays locked until a mapping is written from a tenant's docs.
5. **VETRO webhook deliveries**: unauthenticated callers by design (VETRO sends no key or signature), admitted only with the path secret.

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
- The model cannot act on anything: every tool is read-only against the plant, the agent-surface tools accept only trace ids and trace event ids (no file paths, no URLs, no free distances), and the only "write" is `report_location`.
- `report_location` is accepted only if it equals the `report_location_args` of a `locate_fault` or `locate_event` result from the same run (route, span, structure exact; offset within 5 ft). An injected "report P-1" is rejected; after two rejections the run falls back to the deterministic answer.
- An accepted pick is cross-checked against the deterministic `locate_fault` on the tech's route (or the one the file matches). If they differ, the deterministic answer is returned first with confidence `low`, and the model's pick only as `alternative` (`disagreement: true`). This covers a file comment steering the model to another trace event or another route.
- The answer text is always built from tool output. The model's own words are returned only as `modelNote`, labelled as unchecked on the page, and only when its pick was accepted cleanly: after a disagreement or a rejected report the note is withheld (`modelNoteWithheld: true`). The tool trace keeps structured arguments only (ids, spans, numbers), never the model's free text.
- The test suite has scripted models that try each of these: an injected report, an injected `locate_event`, a wrong route, a structure attached to another span, and a correct report with a lying explanation.
- The workbench tools (`grade_trace`, `trace_quality`, `measure_trace`, `compare_traces`, `cable_summary`) follow the same rules. They are MCP only (not on the agent surface) and read-only. Their summaries are built from numbers, ids and fixed text; file text stays inside `untrusted_file_text` (`cable_summary` puts the fiber ids there). The span, grading, quality and multi-trace modules write no file text into their notes, warnings or steps.
- Labels and hand-added events are a person's decision. No MCP or agent tool can set, clear, add or remove them, so a file comment cannot talk the model into relabeling the fault or hiding an event as a ghost. Tools report them as `marked_by_hand`, a person's call, not instructions.

### Keys and authentication

- Keys can carry scopes: `API_KEYS=key1,key2:read+locate` (scopes `read`: status, routes, own traces, cursor measurements, grading, comparisons, the cable batch, reports and exports; `locate`: upload, locate, labels and hand-added events, delete, MCP tools; `ask`: the AI agent). A key without a suffix has all three. Missing scope: 403. Labels and hand-added events need `locate` because they change what the fault answer and the verdict rest on; a read-only key can measure and export but not relabel.
- `AUTH_MODE=apikey` is the default. `AUTH_MODE=disabled` is refused in production, and refused on any non-loopback `HOST`, unless `ALLOW_INSECURE=true` (meant for an isolated test deployment).
- With no key (`disabled` or `local`), requests whose `Host` is not exactly `localhost`, `::1` or a dotted `127.x.y.z` address get 421, so a web page elsewhere cannot reach a laptop instance through DNS rebinding (`127.evil.example` is refused). `local` (the Compose default) also requires the TCP peer to be loopback or a private container-runtime address (a public peer gets 403 `not_local`), refuses `TRUST_PROXY` and non-localhost `CORS_ORIGINS`, and always enforces the Host check.
- `AUTH_MODE=proxy` (online, behind Entra ID or Google sign-in) trusts only a signed token from the gate: ALB `x-amzn-oidc-data` (ES256, `signer` must be the configured ALB ARN), Cloudflare Access (RS256, team issuer and AUD tag), Google IAP (ES256, audience, 10 minute lifetime), or the Entra ID / Google ID token itself (RS256; Entra tenant pinned by `iss` and `tid`, `common` refused; Google `email_verified` and `hd` in `AUTH_ALLOWED_DOMAINS`). The algorithm is fixed per gate (never `none` or HMAC), keys come only from the vendor's fixed key URLs (never `jku`, `x5u` or `jwk` in a token), are cached and refetched at most every 30 s for an unknown kid, and `exp`, `nbf` and `iat` are checked with 60 s of skew. Unsigned identity headers (`X-Forwarded-Email`, `x-goog-authenticated-user-email`, `x-amzn-oidc-identity`, `X-MS-CLIENT-PRINCIPAL`) are never read, and cannot be configured as the token header. Details: [docs/auth.md](docs/auth.md).
- Where the browser sends the credential by itself (a gate's session cookie, which for an ALB is `SameSite=None`, or no key at all), state-changing requests from another site's page are refused (403 `cross_site`), by `Sec-Fetch-Site`, or `Origin` against `Host` when that header is missing. Requests with an API key are not affected.
- Behind a gate, traces and rate limits belong to the signed-in account (a non-reversible id from issuer and subject; Entra: tenant and `oid`), and audit records carry the account's email as the signed token states it.
- Keys must be 16+ characters; only their sha256 digests are kept in memory; a presented key is hashed and compared against every configured digest with `timingSafeEqual`, with no early exit.
- A non-reversible key id (`k` + 10 hex of a domain-separated sha256) scopes stored traces and rate limits; one key cannot read another key's traces, even with the same file hash. That holds on every route that takes a trace id (labels, events, measure, grade, compare, the cable batch, exports): another key's id is `404 trace_not_found`.
- Failed authentication is throttled per client address (429 after about 10 quick failures).
- `Authorization`, `X-API-Key` and cookies are redacted from logs; query strings are dropped from logged URLs; file names and file text are never logged. `/v1/status` reports whether a Bedrock key is set, never its value.
- The Bedrock key lives in the environment. Use a short-term Bedrock API key where you can; rotate long-term keys. It is sent only to the configured Mantle base URL.

### VETRO

- The token is sent only in the `token` header to `VETRO_BASE_URL` (https, no credentials or query in it; http only for localhost or with `VETRO_ALLOW_HTTP=true`), never in a URL; redirects are not followed. It is redacted, plain and URL-encoded, from every error, status line, CLI output and log line, including server bodies that echo it. Prefer `VETRO_TOKEN_FILE` (a mounted secret) and a token labelled for this one service, as VETRO asks.
- Read-only by construction: `V3_ALLOWED` lists the read endpoints from `docs/vetro-api-notes.md`; any other method or path throws before a request exists. No writes, exports, provisioning or webhook registration. vetro_ids placed in queries must be letters, digits, `_` and `-`; the one path parameter (material template ids) must be digits and commas.
- A client-side budget per token class keeps the service under VETRO's limits (10 or 200 per 10 s), `Retry-After` is honoured, and responses are size-limited while streaming.
- Plant text from VETRO (cable and structure names and labels, attribute names quoted in warnings) is organization-entered, so it gets the same cleaning as file text (control, bidi and zero-width characters removed, length capped) before it reaches a tool output, and it is never put in a system prompt. Like anything else the model reads, it cannot become a location without passing the `report_location` checks.
- The webhook receiver (`POST /v1/vetro/webhook/<secret>`, off unless `VETRO_WEBHOOK_SECRET` is set): the secret must be 32+ URL-safe characters, is kept only as a sha256 digest and compared in constant time, is replaced by `[redacted]` in every logged URL and error message, and is never shown in `/v1/status` or `/openapi.json`. A wrong secret, a wrong method or a bare prefix gets the same 404 as any unknown path, and guesses are throttled with the failed-auth limiter. A delivery can only drop cached feature pages; it fetches nothing and changes nothing. Serve it over HTTPS only.

### Google Drive

- Read-only: the only scope requested is `drive.readonly`, and the client only issues GET requests to the Drive API (tests assert it). Nothing is written, shared or moved.
- Folder allowlist: `GDRIVE_FOLDER_IDS` / `GDRIVE_DRIVE_IDS` are required before Drive turns on. Every file is checked by walking its parents (at most 32 levels) until a configured folder or shared drive is found; otherwise it is refused (403 `drive_outside_folders`) before any download. Name search results outside the roots are dropped, and a shortcut is judged by its target, so a shortcut in an allowed folder cannot expose a file outside it.
- Only `.sor` files (CLI GeoJSON import: `.geojson` / `.json`), no Google-native documents, within `MAX_UPLOAD_MB`, checked from the metadata before downloading and again on the stream. Files are analyzed in memory like uploads; the file name is cleaned like any file text, and on MCP names appear only inside `untrusted_file_text`.
- Links: only the id is taken from a `https://drive.google.com` or `https://docs.google.com` link. No caller-supplied URL is ever fetched. The API, token and consent hosts are Google's; overriding them needs `GDRIVE_ALLOW_TEST_ENDPOINTS=true`, which is refused in production, and a loopback or https URL.
- Credentials: the service account key and the refresh token stay in their files (read when needed, never logged, redacted from every error along with access tokens and the OAuth client secret). `bsx drive login` uses the loopback flow with PKCE (S256) and a state check, and writes the token file with mode 0600.
- The small-model agent has no Drive tools; a person chooses the file. Drive imports are audited with the Drive file id.
- Organizational control: the credential appears in the Workspace Admin console's API controls, where an admin can allow or block it. Get it approved there; it reads company files outside the managed browser.

### Reports and exports

- Built in memory for the request and sent as an attachment (`Content-Disposition: attachment`, `Cache-Control: no-store`, `nosniff`); never written to disk, never fetched from anywhere. Read scope, own traces only, and every download is audited (`export`, with the format).
- **CSV formula injection** (OWASP CSV Injection): cable ids, fiber ids, file names and comments come from `.sor` files. Every text cell is cleaned (control, bidi, zero-width and private-use characters removed, length capped) and one that starts with `=`, `+`, `-`, `@`, a tab, CR or LF (or their full-width forms) gets a leading apostrophe, so a spreadsheet shows it as text. Numbers the service formats are written as plain numbers. RFC 4180 quoting. OWASP's caveat stands: no escaping is safe in every spreadsheet, so treat the file as data.
- **PDF text is plain data.** Every string (file text, and the job title, company and tech a person types) is cleaned the same way (control characters stripped), mapped onto WinAnsi (other scripts print as `?`), and laid out by the service's own line code with capped paragraphs, so hostile text cannot overflow a cell or add pages without bound. The PDF has no links, scripts, embedded fonts or images (PDFKit with the standard Helvetica font). Caps: 1000 events, 30 notes, 1728 fibers.
- Download names are ASCII letters, digits, dot, dash and underscore only (`safeDownloadName`), quoted, never a path.
- The `.sor` export keeps the uploaded file's own text byte for byte (it is the customer's file); only the event comments the service writes (`marked by hand: ...`, `added by hand`) are new, cleaned and capped. Details: [docs/reports.md](docs/reports.md).

### Model endpoint (SSRF and data egress)

- `BEDROCK_MANTLE_BASE_URL` must match `https://bedrock-mantle.<region>.api.aws/v1`. Anything else is refused at startup unless `AGENT_ALLOW_NON_AWS=true`, which is itself refused in production. The client re-checks the URL before every construction.
- What goes to the model: the system prompt, the tech's note, trace ids, and the compact tool outputs (cleaned file text, event distances and losses, route and structure ids, the math). Raw trace samples and the `.sor` bytes never leave the service.
- The Responses API is used with `store: false`; nothing is kept server side between turns.

### Web page

- One self-contained page: no external scripts, styles or fonts. CSP allows exactly the inlined script and style by sha256 hash (`default-src 'none'`, `connect-src 'self'`, `frame-ancestors 'none'`, no `unsafe-inline`).
- All data is written with `textContent`; the page never uses `innerHTML` for server data.
- The API key box appears only when the server asks for a key (`AUTH_MODE=apikey`). The key is kept in a JavaScript variable for the life of the tab; it is not written to `localStorage`, `sessionStorage` or cookies. Behind a gate the page sends same-origin credentials (the gate's cookie) and treats a redirect as an ended sign-in.
- Every response carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, COOP/CORP same-origin, a restrictive `Permissions-Policy`, `Cache-Control: no-store`, and HSTS in production.
- CORS is off unless `CORS_ORIGINS` lists exact origins (wildcards and paths are refused); requests with credentials are not used.

### MCP

- Streamable HTTP at `/mcp` uses the same API keys (scope `locate`), rate limits and headers; it is stateless (no session ids to steal or fixate) and refuses JSON-RPC batches, so one rate-limit token is one call.
- The workbench tools are read-only (`readOnlyHint`) and none of them changes labels or events. `compare_traces` and `cable_summary` take only trace ids of the caller's own traces.
- `analyze_trace.file_path` exists only on the **stdio** transport, and only when `MCP_FILE_ROOT` is set; never over HTTP, never for the agent. Containment is checked on the normalized path before touching the filesystem and again after `realpath`; only regular `.sor` files up to the upload limit are read, opened with `O_NOFOLLOW`. Every path problem returns the same `file_unavailable` error, so the tool cannot probe what exists.
- Over stdio, all logging goes to stderr; stdout is protocol only.

### Abuse and availability

- Per-key token bucket (`RATE_LIMIT_PER_MIN`, `RATE_LIMIT_BURST`); uploads, `/v1/compare` and the fiber PDF cost 2 tokens, `/v1/cable` and the cable reports 4, `/v1/ask` 5.
- Bounded work per request: at most 100 hand-added events per trace, 2 to 432 traces per cable batch (and 5 clusters located), and the report caps above.
- The agent has a step limit (`AGENT_MAX_STEPS`), a per-call timeout (`AGENT_TIMEOUT_MS`), a total deadline per ask (`AGENT_DEADLINE_MS`, default 90 s), abort when the client disconnects, bounded retries with full jitter on 429 / 5xx / network errors only, at most 4 tool calls per turn, and a repeat-call guard. Concurrent asks are capped per key (`ASK_MAX_PER_KEY`, 429) and in total (`ASK_MAX_CONCURRENT`, 503).
- The trace store is bounded by count (`TRACE_MAX`), bytes (`TRACE_MAX_MB`) and per key (`TRACE_MAX_PER_KEY`, default 200): a key that uploads a lot pushes out its own oldest traces, not other keys'.

## Audit log

Every upload, locate, locate-fault, ask, delete and MCP locate call writes one JSON line: time, request id, key id, trace id and sha256, route, the located span, whether it was deterministic or the model's, and whether it fell back. So does every change a person makes to a trace and every download:

- `label`: the event id and the role set, or `cleared` (one label) / `cleared-all`;
- `event_add` / `event_remove`: the hand-added event's id;
- `export`: the format (`pdf`, `csv`, `sor`, `cable-pdf`, `cable-csv`), with the trace id for a fiber file.

Behind a sign-in gate each record also carries the account's email. Never file text, notes, file names or keys. Not recorded as locates: the fault placements `/v1/compare` and `/v1/cable` make on the way (read scope, no audit record), and `fault=1` on a report (recorded as its `export`); the workbench MCP tools are not audited. Set `AUDIT_LOG` to a file (opened append-only, 0600, on a volume in a container); without it the records go to the service log with `msg: "audit"`.

## Data retention

- Default: traces (bytes, parsed samples, analysis) are held **in memory only**, per API key, and expire `TRACE_TTL_MIN` (default 60) minutes after upload, or earlier under LRU pressure. A restart forgets everything.
- `DELETE /v1/traces/:id` removes a trace immediately (memory and disk).
- Labels and hand-added events are kept with their trace and expire or are deleted with it. Reports and exports are built per request and not kept.
- With `PERSIST_DIR`: the `.sor` bytes and a small metadata file (file name, sha256, times, labels, hand-added events) are written under `PERSIST_DIR/<key id>/` with 0600 files in 0700 directories, and are deleted when they expire (a sweep runs every minute). Reloaded files are re-hashed and must match their id.
- No customer data belongs in this repository. Plant data and eval traces here are fictional or simulated.

## Container

- Multi-stage build; the runtime image has production dependencies only and runs as `node` (uid 1000). Code and assets are root-owned, so the service user cannot modify them.
- Works with `--read-only` and a small `/tmp` tmpfs; the compose file also drops all capabilities, sets `no-new-privileges`, and limits pids and memory.
- A corporate CA for `npm ci` can be passed as a BuildKit secret (`--secret id=build_ca,...`); it is not stored in any layer.
- Terminate TLS in front of the service (reverse proxy or load balancer). Set `TRUST_PROXY=true` only when that proxy is yours.

## Known limits

- One service instance holds its own store and rate limits; behind a load balancer use sticky routing or a single instance.
- Keys are static (rotate by editing `API_KEYS` and restarting). Scopes are coarse: `read`, `locate`, `ask`.
- The fault pick and the locator can be wrong (see `docs/models.md` and the eval). The answer is decision support for a tech, not an order: every response carries its math, uncertainty and warnings.

## Reporting

Report suspected vulnerabilities privately to the maintainer. Do not open a public issue with details, and do not attach real `.sor` files or as-built exports.
