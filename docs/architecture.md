# Architecture

BackScatteR is one Node.js process. It reads an OTDR `.sor` file, computes the fault with plain code, keeps the result in that process's memory, and serves it through a REST API, a web page and an MCP server. An AI model is optional and sits outside the process. It can explain an answer and lower the confidence shown with it; it cannot change the distances, the verdict or the next steps.

Three facts to hold on to:

1. **The numbers are code.** Distances, losses, the verdict and the next steps are computed by the deterministic core. A model reads a note, calls the same tools, and explains.
2. **State is in memory, in one process.** Traces, rate limits and running asks live in the process, unless `DATABASE_URL` is set: then people, keys and traces are in PostgreSQL and the trace files under `BLOB_DIR`, while rate limits and running asks stay per process. Run one instance (see [State and the single-instance limit](#state-and-the-single-instance-limit)).
3. **Nothing leaves the process unless you turn on an AI provider.** With `AI_PROVIDER=off` (the default) the only outbound calls are a sign-in gate's public key fetches, if you use a gate.

Terms such as OTDR, launch cable and MCP are in the [glossary](glossary.md).

## Components

| Component | What it does | Code |
|---|---|---|
| Parser | Reads the `.sor` bytes (the SR-4731 format, versions 1 and 2) into settings, samples and the instrument's event table. Runs in a worker thread. | `src/sor/` |
| Trace analysis | Finds events in the samples, detects a launch cable and the fiber end, flags ghosts and warnings. Built on the vendored Backscatter engine. Runs in the same worker thread. | `src/trace/`, `vendor/` |
| Deterministic core | Picks the fault, writes the verdict and next steps, grades against limit profiles, measures at cursors, compares traces, builds reports. No model call anywhere in it. | `src/tools/finding.ts`, `src/tools/workbench.ts`, `src/measure/`, `src/span/`, `src/quality/`, `src/multi/`, `src/report/` |
| Worker pools | Two pools on the same mechanics: one runs parse and analysis off the main thread with a hard time limit per file, the other the cursor measurements, one tool per job (and the other measurements on the samples: the possible-gainer readings of a fault answer, a hand-added event, the second opinion's losses), with a hard time limit per tool (7 s) and a cache of recently measured samples by sha256 (only the numbers the tools read cross the thread, never file text). Each has a bounded queue and a fair share per key (the measure pool takes turns between keys every tool, and between requests in the no-key modes), and they do not share workers, so uploads and measurements never wait for each other. A bad file cannot stall other requests. The owner check and the argument checks of a measurement stay on the main thread. What a fault answer still does on the main thread (the pick, the grade, the picture, the PDF) holds it under 250 ms on a 1,048,576-sample file with 400 gain events (`test/main-thread-1m.test.ts`). | `src/tools/worker-pool.ts`, `src/tools/analyze-pool.ts`, `src/tools/measure-pool.ts` |
| Store | Holds each analyzed trace, its labels and hand-added events, per key, with a time limit and a size limit. Memory, plus disk only if `PERSIST_DIR` is set. | `src/store.ts` |
| REST API | Fastify. Checks the credential, the scope and the rate limit, runs the route, writes the audit record, and returns JSON errors with a request id. | `src/http/` |
| Web page | One self-contained page served by the same process. It calls the REST API like any other client. | `src/web/` |
| MCP server | The same tools over MCP, for AI clients. Streamable HTTP at `/mcp` (stateless), or stdio as a separate local process. | `src/mcp/`, `src/tools/defs.ts` |
| Agent | Optional. A tool loop that lets a model read the technician's note and call the tools, then checks its final report against the deterministic answer. | `src/agent/` |
| Second opinion | Optional, off by default. One Anthropic call over two pictures of the trace; advisory notes only. | `src/agent/review.ts` |
| CLI (`bsx`) | The same functions from a terminal, in process, with their own memory store. `bsx serve` runs the HTTP service. | `src/cli.ts` |

## Components and trust boundaries

```mermaid
flowchart LR
  subgraph clients["Clients: not trusted"]
    browser["Browser: web page"]
    script["Scripts and curl"]
    mcpc["MCP clients over HTTP"]
  end

  gate["Sign-in gate (optional)<br/>load balancer, Cloudflare Access,<br/>IAP or oauth2-proxy"]

  subgraph proc["BackScatteR process: one instance, trusted"]
    api["REST API and page<br/>credential, scope, rate limit, audit"]
    mcp["MCP server at /mcp"]
    pool["Worker threads<br/>parse and analyze, time limit"]
    core["Deterministic core<br/>fault pick, grade, measure,<br/>compare, reports"]
    store[("Trace store<br/>memory")]
    agent["Agent loop<br/>only with AI_PROVIDER set"]
    review["Second opinion<br/>only with REVIEW_ENABLED"]
  end

  disk[("Optional disk<br/>PERSIST_DIR, AUDIT_LOG")]
  ai["AI provider: not trusted<br/>Anthropic API or Bedrock Mantle"]
  jwks["Gate public keys<br/>no trace data"]

  browser --> gate
  script --> gate
  mcpc --> gate
  gate --> api
  gate --> mcp
  api --> pool
  mcp --> core
  api --> core
  pool --> store
  core --> store
  core --> agent
  agent -. "note, trace id, tool results" .-> ai
  core --> review
  review -. "two pictures and event data" .-> ai
  store -.-> disk
  api -.-> disk
  api -. "fetch signing keys" .-> jwks
```

Boundaries, in the order a request meets them:

| Boundary | What is checked there |
|---|---|
| Client to service | A credential on every path except `GET /healthz`, the page shell, the favicon, the brand and font files and `/.well-known/security.txt`: an API key, a signed token from your gate, or (`AUTH_MODE=local`, `lan`) a network boundary. Then the scope, the rate limit, and for browser-borne credentials a cross-site check. See [auth.md](auth.md). |
| The `.sor` file | Untrusted bytes and untrusted text. Size limit before parsing, a format check, a worker thread with a time limit. Text read from the file is cleaned and reaches a model only inside a field named `untrusted_file_text`. |
| The model | An untrusted planner. Its tool calls are validated, its final report must equal a tool result, and the answer is built from the tools' output. |
| Service to AI provider | Outbound HTTPS to Anthropic or Amazon Bedrock Mantle, only when an AI feature is on. Exactly what is sent: [data-handling.md](data-handling.md#what-is-sent-to-the-ai-provider). |
| Service to disk | Nothing is written unless `PERSIST_DIR` or `AUDIT_LOG` is set. Files are `0600` in `0700` directories. |

## How an upload flows

`POST /v1/traces` with a `.sor` file:

1. **Request checks.** Host check (no-key modes), credential, scope `locate`, cross-site check, rate limit (2 tokens).
2. **Size and format.** At most `MAX_UPLOAD_MB`; not empty; must look like a `.sor` file (`415 not_sor` otherwise).
3. **Dedupe.** The file's SHA-256 is computed. If the same key already holds the same bytes, the stored trace is reused and its expiry time is renewed. No second analysis.
4. **Analysis in a worker thread.** The parser and the analysis run in the pool, limited by `ANALYZE_TIMEOUT_MS` (`422 analysis_timeout`). Too many files waiting gives `503 analyzer_busy`; too many for this key gives `429 too_many_analyses`.
5. **Store.** The trace is kept in memory under the key and an id (the first 16 characters of the SHA-256), expiring `TRACE_TTL_MIN` minutes later. With `PERSIST_DIR`, the bytes and a metadata file are also written to disk.
6. **First fault pick.** The deterministic core picks a fault event from the trace alone (no expected length yet).
7. **Audit.** One `upload` record (key id, trace id and hash, never file text).
8. **Response.** `201` with the trace, the pick and the expiry time.

## How an ask flows

`POST /v1/ask` with a trace id (or a file, which is uploaded first as above), an optional note and an optional expected length. The expected length is the one number that lets the service say "break".

1. **Request checks.** As above, scope `ask`, rate limit (5 tokens).
2. **Deterministic only?** With `deterministic_only: true` the service answers from code at once, with no model call and no ask slot.
3. **Ask slot.** At most `ASK_MAX_PER_KEY` asks per key and `ASK_MAX_CONCURRENT` in all (`429 too_many_asks`, `503 busy`). The second opinion shares these slots.
4. **AI off:** the deterministic core builds the answer: the picked event, distance on the display, distance past the launch cable and the plus or minus, loss and reflectance, the outcome (`break`, `end_of_fiber`, `reaches_expected`, `event_of_concern`, `marked_fault` or `no_clear_fault`), the verdict and the next steps.
5. **AI on:** the agent loop sends the cleaned note, the trace id and the expected length to the model, which calls the tools (`find_fault`, `describe_event`, `analyze_trace`) and finishes with `report_finding`. The code then checks:
   - the report must equal the `report_finding_args` of a tool result from this run, or it is rejected (two rejections end the run);
   - the pick is compared with the deterministic `find_fault` at the same expected length;
   - **agree:** the answer, verdict, next steps and warnings are the deterministic ones; the model can only lower the confidence;
   - **disagree, no report, a timeout or an error:** the deterministic answer comes first with `fallback: true`; a different pick is returned only as an `alternative`.
6. **Words.** The model's own sentences come back separately as a labelled `modelNote`, scrubbed of distances, losses, numbers and verdict words, and not shown at all when it repeats five words in a row of the file's own text, like the second opinion's text (`src/agent/model-text.ts`; event ids and wavelengths stay), and withheld after a disagreement or a rejected report.
7. **Audit.** One `ask` record: the event id, its display distance, whether the source was deterministic or the model, and whether it fell back.

## How the second opinion flows

`POST /v1/traces/:id/review` runs only when someone asks for it, and only if `REVIEW_ENABLED=true` with `AI_PROVIDER=anthropic` and a key (otherwise `409 review_unavailable`). Code draws two pictures of the trace and sends them with the code's own data to one Anthropic call. The model points at positions; code snaps each to a real event or sample and measures there. Distances, units and verdict words in its text are stripped. The result is advisory: nothing reads it back into `/v1/ask`, the fault, the grade, the verdict, a label or an event.

## What the model can and cannot do

| It can | It cannot |
|---|---|
| Read the technician's note | Compute or convert a distance |
| Call `find_fault`, `describe_event`, `analyze_trace`, `report_finding` with trace and event ids | Read a file path, a URL or any other trace's data (ids belong to the calling key) |
| Choose between candidate events the tools returned | Make a finding that no tool produced |
| Explain, in a labelled `modelNote` | Change the verdict, the next steps or the warnings |
| (second opinion) Point at positions on a picture | Set a label or add an event: only a person does, through the REST routes |

## State and the single-instance limit

| State | Where it lives | How long |
|---|---|---|
| Analyzed traces, labels, hand-added events | Process memory; also disk under `PERSIST_DIR` if set | `TRACE_TTL_MIN` after upload (default 60 minutes); lost on restart unless persisted |
| Rate-limit buckets, the failed-sign-in throttle, running-ask counters | Process memory | Idle buckets are dropped after 10 minutes; all reset on restart |
| Rendered trace pictures (up to 32) | Process memory | Until pushed out by newer ones or a restart |
| API key digests, gate signing-key cache | Process memory | Until restart (keys are read once at startup) |
| Audit records | The file named by `AUDIT_LOG`, otherwise standard output as lines marked `"log":"audit"` (not through the log level) | Until you remove them; the service never prunes them |

Without `DATABASE_URL` there is no database, no cache server and no shared volume, and everything above is per process. With it, traces, labels, hand-added events and the expected length are rows in PostgreSQL, kept `TRACE_RETENTION_DAYS` (default 365) after their last upload, the files are under `BLOB_DIR`, and each person and key is a row recorded on its first request ([configuration.md](configuration.md#uploads-traces-and-storage)); the analysis of a stored file is cached per process and worked out again when needed.

**Run one instance.** A second instance would not see traces uploaded to the first, so a request for a trace id could answer `404 trace_not_found` depending on which instance a load balancer picked. Rate limits and ask limits would also be per instance. There is no multi-instance support today; sticky routing only hides the problem for as long as the instance stays up. The EKS template runs one replica for this reason. With `DATABASE_URL` the traces are shared, but their files are in one `BLOB_DIR` folder and the rate and ask limits stay per process, so run one instance there too until a shared file store is added.

Without `PERSIST_DIR`, a restart, a crash or a new version empties the store. The EKS template keeps traces on a persistent volume (`PERSIST_DIR=/data/traces`, [eks.md](eks.md#storage)), so a rollout or a restart does not; only the first rollout onto that volume starts empty. Technicians upload again after that one. With `PERSIST_DIR` on a local disk, bytes and labels survive a restart, and a persisted trace is analyzed again the first time it is read.

In the no-key modes (`local`, `lan`, `disabled`) every client is the same owner, so everyone who can reach the service sees the same traces. With `apikey` or a gate, a trace belongs to the key or the signed-in account that uploaded it, and every route answers another owner's trace id with `404 trace_not_found`.

## What is not here yet

Readers from larger operations often look for these. They do not exist at this version:

- a metrics endpoint (nothing in Prometheus or OpenTelemetry form);
- signed images or a published scan report (the scan is a script you run, see below);
- a shared trace store, and so more than one instance.

What exists for day-to-day running is in [operations.md](operations.md).

What the repository does have for checking and building:

- A GitHub Actions workflow, `.github/workflows/ci.yml`, on every pull request and push to `master`: on Node 22 (the minimum) and Node 26 (the version the image ships), type check, lint, the tests (the three wall-clock files in their own step), the build, the accuracy gate on the 44 baseline cases and the three scripted-model evals; `npm audit` on the runtime dependencies, a check that the SBOM matches the installed packages and the license check; and a Docker build that checks the digest pin and the image's SBOM, starts the service, and runs Trivy on the repository and the image ([docker.md](docker.md#ci-image-job)). It pushes nothing, tags nothing and uses no secret; the Trivy archive hash is recorded in `scripts/install-trivy.sh`, and the repository variable `TRIVY_SHA256` can override it. A second workflow, `.github/workflows/end-grid-full.yml`, runs the whole end-of-fiber grid (`npm run test:end-full`) weekly and on demand. Dependabot opens update pull requests daily and `.github/workflows/dependabot-auto-merge.yml` merges each once every other check has passed.
- `npm run scan` (`scripts/scan.sh`): Trivy on the repository and, given an image name, on the image; `npm run scan -- --release <image>` is the stricter release run. The release checklist in [operations.md](operations.md#before-a-release) runs it.
- The Docker base image is pinned by digest (three busybox packages are upgraded at build time and float; [docker.md](docker.md#the-base-image-and-its-licenses)), and the build writes a CycloneDX SBOM of the npm packages to `/app/sbom.cdx.json` in the image ([docker.md](docker.md)).
