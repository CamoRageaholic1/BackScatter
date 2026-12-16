# backscatter-api build plan (internal)

Goal: upload an OTDR `.sor` file and get the fault along the fiber (display distance, distance past the launch cable, plus or minus, loss, reflectance, pass / fail verdict, next steps). Plus: an API for AI (tools) and for people, and a small model (Bedrock Mantle gpt-oss-20b class) should be able to drive it.

Design rule: **deterministic first.** Parsing, event detection, distance math, grading and comparisons are code. The model only (1) reads the tech's note and the file metadata, (2) calls tools, (3) chooses between candidates the tools return, and (4) explains the answer with the numbers the tools produced. A small model must never be asked to do arithmetic or read raw tables.

Decisions already made by the user:
- Standalone service (this repo), built on the Backscatter engine (vendored from ../backscatter/src by `npm run vendor`).
- AI runs on **Amazon Bedrock Mantle** (OpenAI-compatible, `https://bedrock-mantle.<region>.api.aws/v1`, Bedrock API key as Bearer). Default model `openai.gpt-oss-20b`; `openai.gpt-oss-120b` as the big comparison. Non-AWS base URLs are rejected unless `AGENT_ALLOW_NON_AWS=true` (for local test doubles only).

Layout and ownership (do not edit files you do not own):

| path | owner |
|---|---|
| package.json, tsconfig.json, src/contract.ts, src/engine.ts, scripts/vendor.mjs, docs/BUILD.md | lead |
| src/sor/**, src/trace/**, test/sor*.test.ts, test/trace*.test.ts, test/fixtures/sor/**, test/fixtures/golden/**, scripts/make-goldens.py, and backward-compatible edits to ../backscatter/src/engine.js | SOR agent |
| src/config.ts, src/store.ts, src/tools/**, src/http/**, src/mcp/**, src/agent/**, src/eval/**, src/cli.ts, src/web/**, test/service*.test.ts, test/agent*.test.ts, test/eval*.test.ts, Dockerfile, docker-compose.yml, .env.example, README.md, CLAUDE.md, SECURITY.md, docs/api.md, docs/models.md | service agent |

Conventions:
- TypeScript, ESM (`"type": "module"`), NodeNext resolution: relative imports end in `.js` (e.g. `import { parseSor } from '../sor/parse.js'`).
- Tests: `node:test` + `node:assert/strict`, run with `node --import tsx --test test/<yours>*.test.ts`. The full suite is `npm test`. `npm run lint` (ESLint with typescript-eslint, `eslint.config.js`: unused code, unawaited promises and a few unsafe constructs such as `new Function`; no style rules and no formatter) and `npm run typecheck` must pass too. Four files check wall-clock budgets and fail under load or coverage instrumentation without a regression (`measure-limits`, `main-thread-1m`, `trace-perf`, `regex-sonar-pins`): `npm run test:main` runs everything else, `npm run test:timing` runs those four one at a time, and `npm run coverage` prints Node's built-in coverage of `src/` over the `main` files (no threshold is enforced; the four timing files are left out, so the figure can only be lower than the full suite's). `npm run sbom`, `npm run scan` and the release checklist are in [operations.md](operations.md#before-a-release). `.github/workflows/ci.yml` runs typecheck, lint, the tests, the build and the four no-key evals on Node 22 and 26, `npm audit`, the SBOM and license checks, and a Docker build with the Trivy scan, on every pull request and push to `master`; `.github/workflows/end-grid-full.yml` runs `npm run test:end-full` weekly and on demand.
- Types come from `src/contract.ts`. Add optional fields only; report additions.
- No new npm dependencies without need. Installed: fastify 5, @fastify/multipart 10, @modelcontextprotocol/sdk 1.30, zod 4, openai 7, pg 8 (the database driver), tsx, typescript 7.0; for lint: eslint 10, @eslint/js, typescript-eslint, globals; for the database tests: @electric-sql/pglite (dev only).
- The Backscatter engine is `import { BSEngine, BSRoute, BS_SCENARIOS } from '../engine.js'` (CommonJS globals, typed any).
- - No em dashes (U+2014) in any user-facing text. No real customer data anywhere in the repo.

## Local patches to vendor/*.cjs

`npm run vendor` overwrites `vendor/` from `../backscatter/src`. Until a patch below is made upstream in `../backscatter/src/engine.js`, re-apply it after every refresh (search for `backscatter-api local patch`).

**engine.cjs: per-result fibre slope gate (multimode, 850 nm).** The analysis treats any window steeper than `MAX_ATT_DBKM` (3.0 dB/km) as not fibre backscatter. Cabled multimode fiber is up to 3.5 dB/km at 850 nm, so on OM1 / OM2 traces the fits, the splices and the section attenuation were lost. Four hunks, no change when the new field is absent:

1. `maxAttOf(res)`, next to `misfitOf` / `satLevelOf`: `res.maxAttDbKm` when it is a positive number, else `MAX_ATT_DBKM`.
2. `analyzeCore`: `const MAX_ATT_DBKM = maxAttOf(res);` right after `const MISFIT_DB = misfitOf(res);` (shadows the constant for every gate inside the analysis, the way `MISFIT_DB` already is).
3. `measureCtx`: `maxAtt: maxAttOf(res)` in the context object.
4. `windowClean`: `c.maxAtt` in place of `MAX_ATT_DBKM`.

`src/trace/analyze.ts` sets `maxAttDbKm` to 5.0 dB/km on 850 nm traces only (`MM850_MAX_ATT_DBKM`); singlemode and 1300 nm results do not carry it, so the singlemode analysis is unchanged. An unpatched engine ignores the field (850 nm multimode traces then lose events again; `test/multimode.test.ts` catches it). The multimode fiber data itself is not in the engine: simulations pass it per fiber element (`engineFiberParams` in `src/plant/fiber.ts`), see `docs/multimode.md`.
