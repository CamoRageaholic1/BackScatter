# backscatter-api

A tech uploads an OTDR `.sor` file. The service reads it, finds the fault event, matches the as-built route from the file's cable ID and locations, does the distance math (launch cable, IOR, helix factor, slack, risers, splice coils, calibration against known splice cases), and says which pole and span the break is in, with the uncertainty, a search window and the jacket footage mark to look for.

It has three front doors onto the same deterministic core:

- a **REST API** and a small **web page** for people (drop a file, see the trace and the answer);
- an **MCP server** (stdio and Streamable HTTP) for AI clients such as Claude Desktop, Claude Code and Open WebUI;
- an optional **AI agent** on Amazon Bedrock Mantle (`openai.gpt-oss-20b` by default) or the Anthropic API (`claude-sonnet-5-5` by default) that reads the tech's note and drives the same tools.

**The math is code, not the model.** Parsing, event detection, route matching, distance conversion and calibration are deterministic. The model only reads the note, calls tools, chooses between candidates the tools return, and explains the answer. Its final report must equal a tool result, and is then checked against the deterministic answer; if it does not match, disagrees, or the model does not finish, the service returns the deterministic answer first and says so (`fallback: true`, and `disagreement: true` with the model's pick as `alternative`). The answer text always comes from the tools; the model's own words are a separate, labelled `modelNote`.

All plant data in this repo is fictional (the eight Backscatter training routes on a made-up Maine network, Northline Fiber). VETRO is read live through its Integrations API v3 (read endpoints only) once you give it a token; the tests run against a fake VETRO server with fictional features.

## What it does

- **Locates the fault** on the as-built route: pole, span, offset, uncertainty and jacket mark, with the math ([docs/api.md](docs/api.md)).
- **Labels**: a person says what an event is (launch cable end, connector, splice, splitter, bend, fault, far end, ghost), and the analysis uses it: loss limits, launch offset, far end, fault pick, calibration, pass / fail. The measured values never change; clearing a label restores the engine's reading. A person can also add an event the table missed, measured at a cursor. Only a person does this, never the AI ([docs/labels.md](docs/labels.md)).
- **Cursor measurements**: level, two-point loss, LSA dB/km, 5-point splice loss, reflectance, ORL, each with its worked steps ([docs/measurements.md](docs/measurements.md)).
- **Span and pass / fail** against cited limit profiles (TIA-568.3-E, ISO/IEC 14763-3, or the job's own), and **shot-quality checks** that say how to shoot again ([docs/pass-fail.md](docs/pass-fail.md)).
- **Several traces**: bidirectional average, two-wavelength bend check, baseline comparison, whole-cable batch with the clusters placed on the route ([docs/multi-trace.md](docs/multi-trace.md)).
- **Multimode** 850 / 1300 nm as well as single-mode ([docs/multimode.md](docs/multimode.md)).
- **Reports and exports**: fiber and cable PDFs, CSVs, and the `.sor` with the corrected event table ([docs/reports.md](docs/reports.md)).

## 60-second quickstart

Needs Node 22.

```sh
npm ci
npx tsx src/cli.ts eval make          # writes 44 simulated .sor files to eval/out/cases/
AUTH_MODE=disabled npm run dev        # http://127.0.0.1:8080 (auth off is allowed on loopback only)
```

Open http://127.0.0.1:8080 and drop `eval/out/cases/plowed-under-s1-1550-ideal.sor` on the page. You get the trace, the event table, the matched route, and "P-96 to P-97, 21 ft past P-96" with the math.

Or from the command line:

```sh
npx tsx src/cli.ts locate eval/out/cases/plowed-under-s1-1550-ideal.sor
npx tsx src/cli.ts analyze test/fixtures/sor/demo_ab.sor
npx tsx src/cli.ts routes gouldsboro
```

For anything other than your own laptop, use keys:

```sh
cp .env.example .env
# set API_KEYS=$(openssl rand -hex 24) in .env
npm run dev
curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:8080/v1/status
```

## REST API

Auth: `Authorization: Bearer <key>` or `X-API-Key: <key>` on everything except `GET /healthz` and the page shell `GET /`. Online, put it behind Entra ID or Google sign-in (an AWS load balancer, Cloudflare Access, Google IAP or oauth2-proxy) with `AUTH_MODE=proxy`: no key box, the page shows who is signed in, and API keys stay optional for scripts ([docs/auth.md](docs/auth.md)). On AWS EKS behind an ALB with Entra ID sign-in: `deploy/eks/` and [docs/eks.md](docs/eks.md). Docker on your own computer runs `AUTH_MODE=local`: no key, this computer only. Errors are always `{"error": {"code", "message", "request_id"}}`. Full reference: [docs/api.md](docs/api.md); machine-readable: `GET /openapi.json`.

| Method | Path | What it does |
|---|---|---|
| GET | `/healthz` | liveness (no auth) |
| GET | `/` | the web page (no auth for the shell; its API calls authenticate like any other request) |
| GET | `/v1/status` | version, plant providers (ready / status), AI provider and model, limits |
| POST | `/v1/traces` | upload a `.sor` (multipart field `file`, or `application/octet-stream`); returns the analyzed trace and the fault pick |
| GET | `/v1/traces/:id` | the analyzed trace |
| GET | `/v1/traces/:id/samples?max=4000` | min/max-decimated samples for plotting |
| DELETE | `/v1/traces/:id` | delete now (memory and disk) |
| GET | `/v1/routes?q=` | list routes |
| GET | `/v1/routes/:id` | one as-built route |
| POST | `/v1/routes/find` | rank routes against `cable_id`, `fiber_id`, `location_a`, `location_b`, `text` |
| POST | `/v1/locate` | place one event (`event_id` or `display_m`) on a route |
| POST | `/v1/locate-fault` | one shot: pick the fault, match the route, calibrate, locate |
| POST | `/v1/ask` | multipart (`file`, `note`, `route_id`) or JSON (`trace_id`, `note`, `route_id`): the agent when AI is on, otherwise the deterministic answer |
| POST, DELETE | `/v1/traces/:id/labels` | say what an event is (`{event_id, role}`, `role: null` clears it); `DELETE` clears every label. Scope `locate`, audited |
| POST | `/v1/traces/:id/events` | add an event at a cursor (`{x_m}`), measured from the samples; `DELETE /v1/traces/:id/events/:eventId` removes one. Scope `locate`, audited |
| POST | `/v1/traces/:id/measure` | cursor tools: level, two-point loss, LSA dB/km, 5-point splice loss, reflectance, ORL |
| POST | `/v1/traces/:id/grade` | span and pass / fail against a limit profile, with shot-quality findings |
| GET | `/v1/traces/:id/quality`, `/v1/profiles` | shot-quality findings; the limit profiles and their sources |
| POST | `/v1/compare` | two traces of one fiber: `bidirectional`, `wavelengths` (bend check) or `baseline`, optionally located |
| POST | `/v1/cable` | many fibers of one cable: rows with pass / fail, clusters placed on the route, outliers |
| GET | `/v1/traces/:id/report.pdf`, `events.csv`, `labeled.sor` | fiber report, event table, the `.sor` with the corrected event table (audited) |
| POST | `/v1/cable/report.pdf`, `/v1/cable/report.csv` | cable report and table (audited) |
| GET | `/openapi.json` | OpenAPI 3.1, generated from the zod schemas |
| POST | `/mcp` | MCP Streamable HTTP (stateless, same API keys) |

```sh
ID=$(curl -s -H "Authorization: Bearer $KEY" -F file=@shot.sor http://127.0.0.1:8080/v1/traces | jq -r .id)
curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"trace_id\":\"$ID\"}" http://127.0.0.1:8080/v1/locate-fault | jq .answer
```

## Tools (MCP and agent)

One set of tool definitions (`src/tools/defs.ts`), shared by MCP and the agent. Outputs are compact JSON with a one-paragraph `summary`; text from the file is always inside `untrusted_file_text`, marked as data.

| Tool | Use |
|---|---|
| `locate_fault {trace_id, route_id?}` | one-shot answer: fault pick, route match, calibration, span / offset / uncertainty / jacket mark, math, alternatives, `report_location_args` |
| `locate_event {trace_id, route_id, event_id \| display_m, direction?, launch_m?, helix_factor_pct?, calibrate?}` | place a specific event or distance (the agent gets `event_id` only) |
| `analyze_trace {trace_id \| sor_base64 \| file_path}` | events, fiber end, preliminary fault pick (`file_path` only over stdio MCP and only inside `MCP_FILE_ROOT`) |
| `find_route {cable_id?, fiber_id?, location_a?, location_b?, text?}` | ranked route candidates |
| `get_route {route_id}` | compact as-built: cable spec, helix factor, key structures |
| `report_location {...}` | agent only: the required final answer, checked against the tool results |
| `grade_trace {trace_id, profile?, launch_end?, receive_start?, connector_kind?, route_id?}` | MCP only: span and pass / fail, with shot-quality findings |
| `trace_quality {trace_id, route_id?, expected_length_m?}` | MCP only: can this shot be trusted, and what to change |
| `measure_trace {trace_id, tool, x_m?, a_m?, b_m?}` | MCP only: one cursor measurement with its steps; stores nothing |
| `compare_traces {kind, a, b, locate?, route_id?}` | MCP only: bidirectional, two wavelengths or baseline |
| `cable_summary {trace_ids, expected_length_m?, profile?, route_id?}` | MCP only: the whole-cable batch |

The workbench tools read and grade what is stored. No tool sets labels or adds events: those are a person's decisions, made through REST ([docs/labels.md](docs/labels.md)).

## MCP setup

Build once (`npm run build`), or point at `src/mcp/main.ts` through `tsx`.

**Claude Code** (stdio, reads `.sor` files from one folder):

```sh
claude mcp add backscatter -e MCP_FILE_ROOT=$HOME/OTDR -- npx --prefix /path/to/backscatter-api tsx /path/to/backscatter-api/src/mcp/main.ts
```

Or over HTTP against a running service:

```sh
claude mcp add --transport http backscatter https://bsx.example.net/mcp --header "Authorization: Bearer $KEY"
```

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "backscatter": {
      "command": "npx",
      "args": ["--prefix", "/path/to/backscatter-api", "tsx", "/path/to/backscatter-api/src/mcp/main.ts"],
      "env": { "MCP_FILE_ROOT": "/Users/you/OTDR" }
    }
  }
}
```

Then ask: "Analyze break-shot.sor and tell me which span the break is in."

**Open WebUI via mcpo** (exposes the stdio server as an OpenAPI tool server):

```sh
MCP_FILE_ROOT=/srv/otdr uvx mcpo --port 8000 --api-key "$MCPO_KEY" -- \
  npx --prefix /opt/backscatter-api tsx /opt/backscatter-api/src/mcp/main.ts
```

In Open WebUI: Settings, Tools, add `http://<host>:8000` with the mcpo key. Keep mcpo on a private network; its key is the only gate in front of the tools.

## AI on Amazon Bedrock Mantle (optional)

1. In the Bedrock console for your region, enable access to `openai.gpt-oss-20b` (and `openai.gpt-oss-120b` if you want the comparison).
2. Create a Bedrock API key (short-term keys expire; long-term keys should be scoped to Bedrock and rotated).
3. Set in `.env`:

```sh
AI_PROVIDER=bedrock_mantle
BEDROCK_MANTLE_BASE_URL=https://bedrock-mantle.us-east-1.api.aws/v1
BEDROCK_API_KEY=...
BEDROCK_MODEL=openai.gpt-oss-20b
AGENT_API=chat            # or responses (store:false, transcript re-sent each turn)
```

The base URL must be `https://bedrock-mantle.<region>.api.aws/v1`; anything else is refused unless `AGENT_ALLOW_NON_AWS=true` (local test doubles only, refused in production). With `AI_PROVIDER=off` (the default) `/v1/ask` answers deterministically. Why a 20B model is enough, and what it costs per call: [docs/models.md](docs/models.md).

## AI on the Anthropic API (optional)

The same agent, the same tools and the same checks (the AI stays non-authoritative), over the Anthropic Messages API with the official `@anthropic-ai/sdk`.

| Variable | Default | |
|---|---|---|
| `AI_PROVIDER` | `off` | `anthropic` selects this provider |
| `ANTHROPIC_API_KEY` | | the API key; required when selected (startup fails without it, or without `ANTHROPIC_API_KEY_FILE`) |
| `ANTHROPIC_API_KEY_FILE` | | a file holding the key (a mounted secret), read when `ANTHROPIC_API_KEY` is empty |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | any Claude model with adaptive thinking and effort |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | https only |

`AGENT_MAX_STEPS`, `AGENT_TIMEOUT_MS` (per call), `AGENT_RETRIES` (429, 529 overloaded, other 5xx, network), `AGENT_DEADLINE_MS`, `AGENT_MAX_OUTPUT_TOKENS` (`max_tokens`, thinking included) and `AGENT_REASONING_EFFORT` (`output_config.effort`) apply as for Bedrock; `AGENT_API` does not. The key is never logged and never returned: `/v1/status` reports only `keySet`.

**Local development**: put the key in the environment (or in `.env`, which is gitignored):

```sh
AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=...            # from the Claude Console
# ANTHROPIC_MODEL=claude-sonnet-5-5
```

**Production**: do not bake the key into the image or a committed file. Keep it in AWS Secrets Manager (or another secrets manager) and let the platform inject it, either as the `ANTHROPIC_API_KEY` environment variable (on EKS, the External Secrets Operator or the Secrets Store CSI driver syncing it into the `backscatter-secrets` Secret the pod already reads; on ECS, a task definition `secrets` entry) or as a file on the existing `/run/secrets` mount with `ANTHROPIC_API_KEY_FILE=/run/secrets/anthropic-key`. No code change either way. Details: [docs/models.md](docs/models.md#anthropic-api).

## Eval

Build once, then run the compiled command line tool (Node 22):

```sh
npm run build                                          # compiles src/ into dist/
node dist/src/cli.js eval make                         # 44 cases from the 8 Backscatter scenarios (ideal + variants + traps)
node dist/src/cli.js eval baseline                     # deterministic locate_fault, no model
node dist/src/cli.js eval mock                         # scripted fake model (no real AI calls) through the real tool loop, used in CI (automated checks on each change)
node dist/src/cli.js eval mock --provider anthropic    # the same over the Anthropic Messages API
BEDROCK_API_KEY=... node dist/src/cli.js eval run openai.gpt-oss-20b openai.gpt-oss-120b
ANTHROPIC_API_KEY=... node dist/src/cli.js eval run --provider anthropic claude-sonnet-5-5
```

Reports land in `eval/out/` (JSON and a markdown table). Each case is scored with `BSRoute.judge`: a hit means the crew finds it (within the walk radius, or the right structure). The baseline currently hits 44 of 44.

## VETRO

Upload a `.sor`, and the service matches it to a VETRO cable by the file's cable ID and A / B locations, builds the route live from VETRO (poles, network points, slack loops, splice closures, ducts), and puts the break on a pole and span. Three ways in, same route model:

1. **Live, VETRO Integrations API v3.** Read-only: only the documented read endpoints (`settings`, `layers`, `plans`, `features/query`, material templates, and the `network` circuit reads), refused in code for anything else. Built from the tenant Developer Portal ([`docs/vetro-api-notes.md`](docs/vetro-api-notes.md)).

   ```sh
   export VETRO_TOKEN_FILE=~/.vetro-token VETRO_TOKEN_CLASS=personal   # a token labelled for this service
   npx tsx src/cli.ts vetro status          # token check
   npx tsx src/cli.ts vetro layers          # what your tenant has, and which attribute is used for what
   npx tsx src/cli.ts vetro route F12       # the route from VETRO, with every default and warning listed
   PLANT_PROVIDERS=vetro npm run dev        # then drop a .sor on the page
   ```

   VETRO does not store helix factor, group index, IFC or riser lengths: give them once in `VETRO_DEFAULTS` or per cable in `VETRO_ROUTE_OVERRIDES`. Until you do, each answer says its as-built rests on defaults. Optional: point a VETRO webhook at `/v1/vetro/webhook/<VETRO_WEBHOOK_SECRET>` so edits in VETRO show up at once. Everything, including the rules for attribute picks and the known gaps: [`docs/vetro-adapter.md`](docs/vetro-adapter.md).
2. **Declarative mapping adapter** for another tenant or API (`VETRO_MAPPING`); ships with no endpoints of its own.
3. **Exports (no token).** Export a project from the VETRO UI as GeoJSON, then:

   ```sh
   npx tsx src/cli.ts geojson inspect export.geojson        # the fields your tenant actually uses
   # write a mapping against those names (start from examples/geojson/fictional-mapping.json)
   npx tsx src/cli.ts geojson import export.geojson --mapping export.mapping.json --out ./routes
   ROUTES_DIR=./routes npm run dev
   ```

   Or drop `export.geojson` and `export.mapping.json` side by side in `ROUTES_DIR`; the file provider imports them on load. Coordinates must be WGS84 lon/lat. Keep real exports out of this repo.

## Google Drive

Load `.sor` files straight from Google Drive: a Drive panel on the page (browse, search by name, or paste a link), `POST /v1/drive/import`, the MCP tools `drive_list` / `drive_import`, and `drive:<id>` or a Drive link anywhere the CLI takes a file (including `bsx geojson` for VETRO exports on Drive). Read-only (`drive.readonly`), limited to the folders in `GDRIVE_FOLDER_IDS` / `GDRIVE_DRIVE_IDS` (checked on every file, whatever the credential could see), `.sor` only, in memory. Use a service account shared on the traces folder for the server, or `bsx drive login` for your own read-only login on your machine. Get your Workspace admin to approve the client first. Setup: [`docs/google-drive.md`](docs/google-drive.md).

## Docker

```sh
docker build -t backscatter-api .
docker run --rm -p 127.0.0.1:8080:8080 --read-only --tmpfs /tmp -e API_KEYS=$(openssl rand -hex 24) backscatter-api
# or
docker compose up --build
```

The image runs as `node` (non-root), works with a read-only root filesystem, and writes nothing unless `PERSIST_DIR` points at a volume. Put TLS in front of it. Local setup with secrets, the CLI in the container (`docker compose run --rm backscatter-api bsx ...`), VETRO and the Drive login: [`docs/docker.md`](docs/docker.md).

## Configuration

Everything is an environment variable, validated at startup (the service refuses to start on a bad value and says which). See [.env.example](.env.example). Highlights: `AUTH_MODE` is `apikey`, `proxy` (behind a sign-in gate, [docs/auth.md](docs/auth.md)), `local` (Docker on this computer) or `disabled` (refused in production and off loopback); `API_KEYS` are compared as sha256 digests in constant time and can carry scopes (`key:read+locate`; scopes `read`, `locate`, `ask`); `CORS_ORIGINS` takes exact origins only; traces live in memory for `TRACE_TTL_MIN` unless `PERSIST_DIR` is set; `AUDIT_LOG` writes an append-only JSON-lines record of who uploaded, located, labeled and exported what (no file text).

## Layout

```
src/config.ts        env validation, key checks
src/store.ts         TTL/LRU trace store (per API key)
src/tools/           tool definitions, service layer, the workbench (workbench.ts), sanitizing, compact views, real wiring (deps.ts)
src/http/            Fastify app (app.ts), entry (main.ts), OpenAPI, security helpers
src/mcp/             MCP server (stdio main.ts; HTTP mounted at /mcp)
src/agent/           tool loop and driver seam, Bedrock Mantle (chat + responses) and Anthropic (messages) drivers, prompt, deterministic answer, mock servers
src/eval/            case builder and runner
src/web/             the page (static/ is inlined at startup)
src/cli.ts           bsx
src/sor, src/trace   .sor parsing and trace analysis, event labels (trace/labels.ts) (SOR module)
src/plant, src/locate  plant providers, route model, fiber tables, locate and calibration (locate module)
src/measure          cursor measurements
src/span, src/quality  span, pass / fail against limit profiles, shot quality
src/multi            bidirectional, bend check, baseline, cable batch
src/report           PDFs, CSVs, the .sor export
```

Security model and data retention: [SECURITY.md](SECURITY.md). Maintainer notes: [CLAUDE.md](CLAUDE.md).
