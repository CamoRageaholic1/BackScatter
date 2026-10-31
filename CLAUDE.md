# CLAUDE.md: maintainer notes for backscatter-api

Read this before changing anything. It is short on purpose.

## What this is

OTDR `.sor` in, the fault along the fiber out: which event, how far past the launch cable (display distance and +/-), its loss and reflectance, the pass / fail verdict and next steps. A deterministic core (parse, analyze, pick the fault, grade, measure, compare) behind a REST API, a web page, an MCP server, and an optional agent on Amazon Bedrock Mantle or the Anthropic API. Built on the Backscatter engine (`vendor/*.cjs`, refreshed with `npm run vendor` from `../backscatter/src`). Files are local uploads only.

Removed on the owner's request (2026-10-30), do not bring back without one: the as-built routes and plant providers (VETRO, route files, GeoJSON), placing a fault on a pole and span (`src/locate`), the VETRO webhook, and Google Drive.

## Non-negotiables

1. **The AI is non-authoritative.** All distance math is code. The model reads notes, calls tools, chooses between tool results and explains. `report_finding` must equal a `find_fault` or `describe_event` result's `report_finding_args` (`trace_id` and `event_id`) or it is rejected; an accepted pick of another event than the deterministic `find_fault` (same expected length) is returned only as an `alternative` behind the deterministic answer, rebuilt with `describe_event` at the caller's expected length; when the pick agrees, the answer, verdict, next steps and warnings are the deterministic `find_fault`'s, never the model's own tool call (the model chooses its tool arguments, so leaving out `expected_length_m` must not weaken the verdict), and the model can only lower the confidence; the model's words are a labelled `modelNote`, withheld after a disagreement or a rejected report. Do not add a path where model text becomes a finding or an answer without those checks, and do not let a model compute or convert distances.
2. **Bedrock Mantle or the Anthropic API only.** With `AI_PROVIDER=bedrock_mantle` the model client talks to `https://bedrock-mantle.<region>.api.aws/v1` with a Bedrock API key; other base URLs are refused unless `AGENT_ALLOW_NON_AWS=true`, which exists for local test doubles and is refused in production. With `AI_PROVIDER=anthropic` it talks to the Anthropic Messages API through `@anthropic-ai/sdk` with an Anthropic API key (`ANTHROPIC_API_KEY` or `ANTHROPIC_API_KEY_FILE`), at `https://api.anthropic.com` or an https `ANTHROPIC_BASE_URL` (plain http only on a loopback address with `AGENT_ALLOW_NON_AWS=true`, the same test-double switch). Both run the same loop and checks (`src/agent/driver.ts` is the seam). Do not add other LLM providers, SDK fallbacks or hard-coded keys.
3. **No customer data in the repo.** No real `.sor` files from the user's plant, no records or exports of it, no names, tickets or addresses. The Backscatter plant (Northline Fiber, Maine) is fictional; eval traces are simulated. Keep it that way in tests, fixtures, docs and screenshots.
4. **`.sor` text is untrusted.** Anything read from a file goes through `src/tools/sanitize.ts` and reaches a model only inside `untrusted_file_text`. Never put file text in a tool `summary`, a system prompt, a log line or `innerHTML`.
5. **No em dashes (U+2014) in user-facing text.** Tool descriptions, summaries, answers, docs, the page.
6. **Secrets stay secret.** Keys are compared as sha256 digests in constant time, never logged, never returned (`/v1/status` says only whether the AI provider's key, Bedrock or Anthropic, is set). Secrets come from the environment or a mounted `*_FILE` only. Every path except `GET /healthz`, the page shell, the favicon and the allowlisted brand and font files (`src/web/assets.ts`) needs a credential (API key, sign-in gate, or `AUTH_MODE=local`); do not add an unauthenticated path.
7. **Labels and hand-added events are a person's decision, never set by the model.** They change what the fault answer and the pass / fail verdict rest on. They are changed only through the REST routes (scope `locate`, a name kept so existing keys keep working; audited as `label`, `event_add`, `event_remove`). No MCP or agent tool sets, clears, adds or removes them; tools only read them (`marked_by_hand`). Do not add one.

## Ownership

| Path | Owner |
|---|---|
| `src/contract.ts`, `src/engine.ts`, `package.json`, `tsconfig.json`, `scripts/`, `docs/BUILD.md` | lead |
| `src/sor/**`, `src/trace/**` (including `src/trace/fiber.ts`) | SOR module |
| `src/config.ts`, `src/store.ts`, `src/tools/**`, `src/http/**`, `src/mcp/**`, `src/agent/**`, `src/eval/**`, `src/cli.ts`, `src/web/**`, service/agent/eval tests, Docker files, top-level docs | service |

Code against `src/contract.ts`. Prefer optional additions; rename or remove a field only when the owner asks, and then update every caller, test and the page in the same change (as with the 2026-10-30 `/v1/ask` shape: `finding`, `fault`, `nextSteps`, `grade`).

## Where things are

- `src/units.ts`: feet or meters for server-written text (`fmtDist`, `formatDistance`; the same rules as the page's `<format>` block, shared test table in `test/units.test.ts`). Values stay meters and JSON stays `*_m`; only text and files follow the unit. The unit rides an AsyncLocalStorage set by each entry point (the HTTP `preHandler` from `?units=` or a body `units`, else `DEFAULT_UNITS`; `callTool`; the CLI `--units`; `ask()`), so every text builder calls `fmtDist(m)` and none takes a unit parameter; outside an entry point it is meters. Text the analysis stores at upload time (trace warnings, launch note) is written in meters and re-written by `reunitText` when read. New distance text: use `fmtDist`, never a bare `${x} m`. The model never converts (prompt rule 1) and cannot choose the unit.
- `src/tools/defs.ts`: the one set of tool definitions (MCP and agent). `callTool()` never throws; errors are data.
- `src/tools/service.ts`: the traces (upload, store, labeled view) and the fault pick: `refinePick()` refines `pickFaultEvent` with the expected far end (the caller's expected length past the launch cable): far-end equipment, fade into noise, bad launch connector, low-signal fallback. Every refinement is guarded to do nothing when the trace breaks short of the far end. Without fiber types it cannot correct one-way losses at dissimilar-fiber splices: that needs a bidirectional average.
- `src/tools/finding.ts`: `findFault()` (the one-shot) and `describeEvent()`: the event, display distance, distance past the launch cable, +/- (pulse width or sample spacing), loss, reflectance, the verdict (FAIL when the fiber ends short of the expected length), the worst shot-quality finding, templated next steps, a warning (pass `launch_m`) when a launch cable may be undetected, and the possible-gainer flag: on a loss pick (not a break or far end), an event before or at the pick whose 5-point loss reads negative beyond its own noise (`isGainerReading` in `src/measure/measure.ts`, the cursor splice-loss rule) sets confidence low, adds a "Possible gainer at ..." warning, lists the gainer as an alternative and the next step to shoot from the other end and use the two-way average. `src/tools/compact.ts` turns it into the tool output with `report_finding_args`.
- `src/tools/service.ts` also holds the labeled view: `viewOf()` merges the hand-added events into the engine's analysis and applies the labels (a copy; the stored analysis never changes), and `setEventLabel()` / `clearLabels()` change the labels. Everything downstream reads traces through `getStored()`, which returns that view.
- `src/tools/workbench.ts`: the OTDR workbench over the labeled view: cursor measurements, hand-added events (`addManualEvent`, `removeManualEvent`), span and grading with shot quality (`gradeTrace`, `traceQuality`), comparisons (`compareTraces`), the cable batch (`cable`), and the files (`fiberFile`, `cableFile`). It maps stored traces onto the modules below, which do the math. No model call.
- `src/trace/labels.ts`: the roles, `validateLabels`, `applyLabels`, `labelsNote` (`docs/labels.md`).
- `src/measure/`: cursor tools on the samples, with worked steps (`docs/measurements.md`).
- `src/span/`: `defineSpan`, `grade`, and the limit profiles with their citations (`profiles.ts`); `src/quality/`: shot-quality findings (`docs/pass-fail.md`).
- `src/multi/`: bidirectional average, bend check, baseline, cable batch; `sim.ts` makes simulated shots for tests (`docs/multi-trace.md`).
- `src/report/`: fiber and cable PDFs, CSVs, the `.sor` export (`docs/reports.md`).
- `src/trace/fiber.ts`: fiber tables and the single-mode / multimode rules (`docs/multimode.md`).
- `src/tools/deps.ts`: the real wiring to the SOR and trace modules. Tests use `test/service-doubles.ts`.
- `src/agent/loop.ts`: the tool loop (`runAgent`) and the Bedrock Mantle drivers for Chat Completions and Responses. `src/agent/driver.ts`: the `Driver` seam every provider implements. `src/agent/anthropic.ts`: the Anthropic Messages API driver and client. `src/agent/mockServer.ts`: the scripted OpenAI-compatible server used by tests and `eval mock`; `src/agent/anthropicMockServer.ts`: the same scripts over the Messages API (`test/agent-anthropic.test.ts`, `eval mock --provider anthropic`).
- `src/http/app.ts`: Fastify, auth, rate limits, headers, errors, routes (the workbench routes under "the OTDR workbench"; `scopeFor()` decides the scope), `/mcp`.
- `src/web/static/`: the page (plain JS, no build step), inlined at startup with a hash-based CSP.
- `src/eval/`: `make-cases.ts` builds `.sor` cases from the scenarios, with the expected display distance, distance past the launch cable and tolerance from `BSRoute.displayAt` (the vendored route model stays for the simulation) and the expected fiber length; `run.ts` scores a hit when both distances are within `tolM` (max of 10 m, the pulse width in meters, 0.5% of the distance).

## Checks before you hand off

```sh
npm run typecheck
npm test                                   # full suite, all modules
npx tsx src/cli.ts eval baseline           # hit = display distance and distance past the launch within tolM. Bar: 39/44 or
                                           # better, and every miss flagged: the 5 misses are the one-way gainer shots
                                           # (a splice hidden behind a dissimilar-fiber gainer seen from the A end), each
                                           # must say "Possible gainer" at low confidence (gainer table: 5/5, 0 false
                                           # flags, gate pass; the command exits 1 when the gate fails). Explain any other miss
npx tsx src/cli.ts eval mock               # mock-good must match the baseline case for case (gainer flags included), 0 invalid calls, 0 fallbacks
npx tsx src/cli.ts eval mock --provider anthropic   # same scripts over the Anthropic Messages API, same bar
# the adversarial mocks (injection, inject-event, wrong-event, mixed-args) must fall back or withhold the note (test/agent*.test.ts)
```

Where `npx tsx <file>` cannot open its IPC pipe (some sandboxes), run the evals from the build: `npm run build && node dist/src/cli.js eval baseline`.

If you touch the page, screenshot it at 1440x900 and 400x860 after loading a generated `.sor` and look at the pictures.

## Known gaps and notes

- `src/engine.ts` finds `vendor/` by walking up from its own location, so `npm run build && npm start` works from `dist/`; `BACKSCATTER_VENDOR_DIR` overrides it.
- One trace cannot tell a bad splice from a dissimilar-fiber junction: a one-way reading is the true loss plus half the backscatter difference. The finding takes losses as read, says so in the next steps, and `compare_traces` bidirectional gives the true loss. This is why the gainer A-end eval cases miss: they are accepted misses, flagged (low confidence, the gainer named, "shoot from the other end"), not fixed. Without fiber types the code does not correct them, and must not invent fiber types.
- The store and rate limits are per process. For more than one instance, add a shared store before scaling out. Labels and hand-added events live in the same store (with `PERSIST_DIR`, in the trace's metadata file), so they share its TTL and its per-process limits.
- Traces belong to the key (or signed-in account) that uploaded them. Every route that takes a trace id, including compare, the cable batch and the exports, answers another key's id with `404 trace_not_found`, never 403: keep it that way, a 403 would confirm the trace exists.
- `vendor/engine.cjs` carries a local patch: the per-result fibre slope gate for 850 nm multimode (`maxAttDbKm`, four hunks, search for `backscatter-api local patch`; `docs/BUILD.md`). It must be upstreamed to `../backscatter/src/engine.js`, or `npm run vendor` drops it; `test/multimode.test.ts` fails when it is gone.
- Multimode is simulated with multimode fiber data per element, but with the engine's single-mode receiver: dead zones, dynamic range and noise are single-mode ones (`docs/multimode.md`, rows 4, 5, 8). The span, pass / fail and multi-trace multimode tests use hand-built traces.
- The vendored engine does not list some non-reflective steps near 0.9 dB on some seeds (0.7 and 1.2 dB are always found). Pass the `.sor` files to the multi-trace functions: they then measure at the mapped position, and the baseline comparison finds the step in the samples (`docs/multi-trace.md`).
- `test/trace-perf.test.ts` checks wall-clock budgets (2 s per crafted file, 200 ms to fail fast). On a loaded machine it can fail without a regression: rerun it alone before chasing it.
- The TIA-568.3-E and ISO/IEC 14763-3 limits in `src/span/profiles.ts` come from vendor and test-lab summaries of the standards (each cited), not from the standards' own text. The APC reflectance under TIA and the 1625 nm inside-plant attenuation are defaults, marked as such (`docs/pass-fail.md`).
- Scopes are coarse (`read`, `locate`, `ask`, as `key:read+locate` in `API_KEYS`); `locate` keeps its name so existing keys keep working. The audit log (`AUDIT_LOG`, JSON lines, no file text) is the record of who uploaded, asked (event id and display distance), labeled and exported what. Uploads, labels, hand-added events and MCP need `locate`; measuring, grading, comparing, the cable batch and the exports are `read`; `/v1/ask` is `ask`.
- Parse + analysis run in a worker pool (`src/tools/analyze-pool.ts`) with a hard timeout. Reloading a persisted trace after a restart re-analyzes in process (it passed the timeout once already).
- Auth modes (`docs/auth.md`): `apikey`, `proxy` (a sign-in gate: ALB, Cloudflare Access, IAP, or the Entra / Google ID token via oauth2-proxy or App Service, verified in `src/http/gate.ts`), `local` (Compose default: localhost Host, local peer, no cross-site writes) and `disabled`. Behind a gate, trust only the signed token: never read `X-Forwarded-Email` or other unsigned identity headers, never let a token pick its own key URL, keep the algorithm fixed per gate, and keep the cross-site write check on gate and no-key requests (the ALB cookie is `SameSite=None`). Tested with generated keys in `test/auth-gate.test.ts`; not yet against a real gate from here. EKS: `deploy/eks/` (templates rendered by `deploy.sh` with the gitignored `*.env` files; the Deployment pins the auth settings; one replica until there is a shared trace store; `OPEN_MCP=true` is the only path past the ALB sign-in, and the service still checks its API key), walkthrough in `docs/eks.md`.
- The first real Bedrock eval has not been run from here (no network path to Bedrock from the build sandbox). Command: `BEDROCK_API_KEY=... npx tsx src/cli.ts eval run openai.gpt-oss-20b openai.gpt-oss-120b`.
- The Anthropic provider has been tested only against `src/agent/anthropicMockServer.ts` (no live call from here). First real run: `ANTHROPIC_API_KEY=... npx tsx src/cli.ts eval run --provider anthropic claude-sonnet-5-5`. The SDK (1.x) sends the key as `Authorization: Bearer`; the mock accepts that or `x-api-key`.
