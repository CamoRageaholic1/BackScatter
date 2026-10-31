# CLAUDE.md: maintainer notes for backscatter-api

Read this before changing anything. It is short on purpose.

## What this is

OTDR `.sor` in, pole and span out. A deterministic core (parse, analyze, match the as-built, locate, calibrate) behind a REST API, a web page, an MCP server, and an optional agent on Amazon Bedrock Mantle or the Anthropic API. Built on the Backscatter engine (`vendor/*.cjs`, refreshed with `npm run vendor` from `../backscatter/src`).

## Non-negotiables

1. **Never invent VETRO endpoints, field names, auth schemes or splice semantics.** The v3 provider (`src/plant/providers/vetro-v3.ts`) uses only what `docs/vetro-api-notes.md` records from the tenant's Developer Portal, and calls only the read endpoints in `V3_ALLOWED`; a new endpoint, parameter or field goes into those notes from the portal first, then into code. Never add a write endpoint, an export, provisioning or webhook registration. Organization attribute names are never hard-coded: they are auto-picked by a stated rule and reported, or set in `VETRO_ATTRS`. What VETRO does not say (helix, IFC, whether a fiber is spliced or expressed at a closure) comes from `VETRO_DEFAULTS` / `VETRO_ROUTE_OVERRIDES` and is warned, never inferred silently. The declarative adapter (`vetro.ts`) still ships with no endpoints and stays gated until a mapping is written from a tenant's docs.
2. **The AI is non-authoritative.** All distance math is code. The model reads notes, calls tools, chooses between tool results and explains. `report_location` must equal a tool result's `report_location_args` or it is rejected; an accepted pick that disagrees with the deterministic `locate_fault` is returned only as an `alternative` behind the deterministic answer; the answer text is built from tool output and the model's words are a labelled `modelNote`. Do not add a path where model text becomes a location or an answer without those checks, and do not let a model compute distances.
3. **Bedrock Mantle or the Anthropic API only.** With `AI_PROVIDER=bedrock_mantle` the model client talks to `https://bedrock-mantle.<region>.api.aws/v1` with a Bedrock API key; other base URLs are refused unless `AGENT_ALLOW_NON_AWS=true`, which exists for local test doubles and is refused in production. With `AI_PROVIDER=anthropic` it talks to the Anthropic Messages API through `@anthropic-ai/sdk` with an Anthropic API key (`ANTHROPIC_API_KEY` or `ANTHROPIC_API_KEY_FILE`), at `https://api.anthropic.com` or an https `ANTHROPIC_BASE_URL` (plain http only on a loopback address with `AGENT_ALLOW_NON_AWS=true`, the same test-double switch). Both run the same loop and checks (`src/agent/driver.ts` is the seam). Do not add other LLM providers, SDK fallbacks or hard-coded keys.
4. **No customer data in the repo.** No real `.sor` files from the user's plant, no as-built exports, no names, tickets or addresses. The Backscatter plant (Northline Fiber, Maine) is fictional; eval traces are simulated. Keep it that way in tests, fixtures, docs and screenshots.
5. **`.sor` text is untrusted.** Anything read from a file goes through `src/tools/sanitize.ts` and reaches a model only inside `untrusted_file_text`. Never put file text in a tool `summary`, a system prompt, a log line or `innerHTML`.
6. **No em dashes (U+2014) in user-facing text.** Tool descriptions, summaries, answers, docs, the page.
7. **Secrets stay secret.** Keys are compared as sha256 digests in constant time, never logged, never returned (`/v1/status` says only whether the AI provider's key, Bedrock or Anthropic, is set).
8. **Labels and hand-added events are a person's decision, never set by the model.** They change what the fault answer and the pass / fail verdict rest on. They are changed only through the REST routes (scope `locate`, audited as `label`, `event_add`, `event_remove`). No MCP or agent tool sets, clears, adds or removes them; tools only read them (`marked_by_hand`). Do not add one.

## Ownership

| Path | Owner |
|---|---|
| `src/contract.ts`, `src/engine.ts`, `package.json`, `tsconfig.json`, `scripts/`, `docs/BUILD.md` | lead |
| `src/sor/**`, `src/trace/**` | SOR module |
| `src/plant/**`, `src/locate/**`, `examples/routes/**`, `docs/vetro-adapter.md` | locate module |
| `src/config.ts`, `src/store.ts`, `src/tools/**`, `src/http/**`, `src/mcp/**`, `src/agent/**`, `src/eval/**`, `src/cli.ts`, `src/web/**`, service/agent/eval tests, Docker files, top-level docs | service |

Code against `src/contract.ts`. Add optional fields only.

## Where things are

- `src/tools/defs.ts`: the one set of tool definitions (MCP and agent). `callTool()` never throws; errors are data.
- `src/tools/service.ts`: everything the tools and routes do. `locateFault()` is the one-shot, including the as-built refinements in `refinePick()` (far-end equipment, dissimilar-fiber backscatter correction, bad launch connector, low-signal fallback, fade into noise) and the undetected-launch hypothesis. Every refinement is guarded to do nothing when the trace breaks short of the far end.
- `src/tools/service.ts` also holds the labeled view: `viewOf()` merges the hand-added events into the engine's analysis and applies the labels (a copy; the stored analysis never changes), and `setEventLabel()` / `clearLabels()` change the labels. Everything downstream reads traces through `getStored()`, which returns that view.
- `src/tools/workbench.ts`: the OTDR workbench over the labeled view: cursor measurements, hand-added events (`addManualEvent`, `removeManualEvent`), span and grading with shot quality (`gradeTrace`, `traceQuality`), comparisons (`compareTraces`), the cable batch (`cable`), and the files (`fiberFile`, `cableFile`). It maps stored traces onto the modules below, which do the math. No model call.
- `src/trace/labels.ts`: the roles, `validateLabels`, `applyLabels`, `labelsNote` (`docs/labels.md`).
- `src/measure/`: cursor tools on the samples, with worked steps (`docs/measurements.md`).
- `src/span/`: `defineSpan`, `grade`, and the limit profiles with their citations (`profiles.ts`); `src/quality/`: shot-quality findings (`docs/pass-fail.md`).
- `src/multi/`: bidirectional average, bend check, baseline, cable batch; `sim.ts` makes simulated shots for tests (`docs/multi-trace.md`).
- `src/report/`: fiber and cable PDFs, CSVs, the `.sor` export (`docs/reports.md`).
- `src/plant/fiber.ts`: fiber tables and the single-mode / multimode rules (`docs/multimode.md`).
- `src/tools/deps.ts`: the real wiring to the SOR, plant and locate modules. Tests use `test/service-doubles.ts`.
- `src/agent/loop.ts`: the tool loop (`runAgent`) and the Bedrock Mantle drivers for Chat Completions and Responses. `src/agent/driver.ts`: the `Driver` seam every provider implements. `src/agent/anthropic.ts`: the Anthropic Messages API driver and client. `src/agent/mockServer.ts`: the scripted OpenAI-compatible server used by tests and `eval mock`; `src/agent/anthropicMockServer.ts`: the same scripts over the Messages API (`test/agent-anthropic.test.ts`, `eval mock --provider anthropic`).
- `src/http/app.ts`: Fastify, auth, rate limits, headers, errors, routes (the workbench routes under "the OTDR workbench"; `scopeFor()` decides the scope), `/mcp`.
- `src/web/static/`: the page (plain JS, no build step), inlined at startup with a hash-based CSP.
- `src/eval/`: `make-cases.ts` builds `.sor` cases from the scenarios; `run.ts` scores with `BSRoute.judge`.

## Checks before you hand off

```sh
npm run typecheck
npm test                                   # full suite, all modules
npx tsx src/cli.ts eval baseline           # must stay at 100% (44/44) or explain each miss
npx tsx src/cli.ts eval mock               # mock-good must match the baseline
npx tsx src/cli.ts eval mock --provider anthropic   # same scripts over the Anthropic Messages API
```

Where `npx tsx <file>` cannot open its IPC pipe (some sandboxes), run the evals from the build: `npm run build && node dist/src/cli.js eval baseline`.

If you touch the page, screenshot it at 1440x900 and 400x860 after loading a generated `.sor` and look at the pictures.

## Known gaps and notes

- `src/engine.ts` finds `vendor/` by walking up from its own location, so `npm run build && npm start` works from `dist/`; `BACKSCATTER_VENDOR_DIR` overrides it.
- The one-way splice correction uses typical backscatter coefficients by fiber type from the engine table. Real reels differ by about 0.1 dB; answers from it carry a warning to confirm bidirectionally.
- The store and rate limits are per process. For more than one instance, add a shared store before scaling out. Labels and hand-added events live in the same store (with `PERSIST_DIR`, in the trace's metadata file), so they share its TTL and its per-process limits.
- Traces belong to the key (or signed-in account) that uploaded them. Every route that takes a trace id, including compare, the cable batch and the exports, answers another key's id with `404 trace_not_found`, never 403: keep it that way, a 403 would confirm the trace exists.
- `vendor/engine.cjs` carries a local patch: the per-result fibre slope gate for 850 nm multimode (`maxAttDbKm`, four hunks, search for `backscatter-api local patch`; `docs/BUILD.md`). It must be upstreamed to `../backscatter/src/engine.js`, or `npm run vendor` drops it; `test/multimode.test.ts` fails when it is gone.
- Multimode is simulated with multimode fiber data per element, but with the engine's single-mode receiver: dead zones, dynamic range and noise are single-mode ones (`docs/multimode.md`, rows 4, 5, 8). The span, pass / fail and multi-trace multimode tests use hand-built traces.
- The vendored engine does not list some non-reflective steps near 0.9 dB on some seeds (0.7 and 1.2 dB are always found). Pass the `.sor` files to the multi-trace functions: they then measure at the mapped position, and the baseline comparison finds the step in the samples (`docs/multi-trace.md`).
- `test/trace-perf.test.ts` checks wall-clock budgets (2 s per crafted file, 200 ms to fail fast). On a loaded machine it can fail without a regression: rerun it alone before chasing it.
- The TIA-568.3-E and ISO/IEC 14763-3 limits in `src/span/profiles.ts` come from vendor and test-lab summaries of the standards (each cited), not from the standards' own text. The APC reflectance under TIA and the 1625 nm inside-plant attenuation are defaults, marked as such (`docs/pass-fail.md`).
- Scopes are coarse (`read`, `locate`, `ask`, as `key:read+locate` in `API_KEYS`); the audit log (`AUDIT_LOG`, JSON lines, no file text) is the record of who located, labeled and exported what. Labels and hand-added events need `locate`; measuring, grading, comparing, the cable batch and the exports are `read`.
- Parse + analysis run in a worker pool (`src/tools/analyze-pool.ts`) with a hard timeout. Reloading a persisted trace after a restart re-analyzes in process (it passed the timeout once already).
- Google Drive (`src/drive/`) is a read-only file source: `drive.readonly`, GET requests only, every file checked against `GDRIVE_FOLDER_IDS` / `GDRIVE_DRIVE_IDS` by its ancestry (shortcuts by their target) before it is listed or read, `.sor` only on the service. Its tools are MCP-only: do not put Drive on the agent surface (a person picks the file). Tested against `test/fake-google.ts`; not yet against real Google from here.
- VETRO v3 has been tested only against the fake server in `test/fake-vetro-v3.ts` (documented shapes, fictional features). The first live check against the tenant is `bsx vetro status` / `layers` / `route` from the owner's machine; see the checklist in `docs/vetro-adapter.md`.
- Auth modes (`docs/auth.md`): `apikey`, `proxy` (a sign-in gate: ALB, Cloudflare Access, IAP, or the Entra / Google ID token via oauth2-proxy or App Service, verified in `src/http/gate.ts`), `local` (Compose default: localhost Host, local peer, no cross-site writes) and `disabled`. Behind a gate, trust only the signed token: never read `X-Forwarded-Email` or other unsigned identity headers, never let a token pick its own key URL, keep the algorithm fixed per gate, and keep the cross-site write check on gate and no-key requests (the ALB cookie is `SameSite=None`). Tested with generated keys in `test/auth-gate.test.ts`; not yet against a real gate from here. EKS: `deploy/eks/` (templates rendered by `deploy.sh` with the gitignored `*.env` files; the Deployment pins the auth settings; one replica until there is a shared trace store), walkthrough in `docs/eks.md`.
- The VETRO webhook receiver (`POST /v1/vetro/webhook/<secret>`) bypasses API-key auth by design; the path secret is compared as a sha256 digest and `safePath()` keeps it out of logs and error messages. Keep it that way.
- The first real Bedrock eval has not been run from here (no network path to Bedrock from the build sandbox). Command: `BEDROCK_API_KEY=... npx tsx src/cli.ts eval run openai.gpt-oss-20b openai.gpt-oss-120b`.
- The Anthropic provider has been tested only against `src/agent/anthropicMockServer.ts` (no live call from here). First real run: `ANTHROPIC_API_KEY=... npx tsx src/cli.ts eval run --provider anthropic claude-opus-5-5`. The SDK (1.x) sends the key as `Authorization: Bearer`; the mock accepts that or `x-api-key`.
