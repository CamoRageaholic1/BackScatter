# Models

The agent is optional. With `AI_PROVIDER=off` every answer is deterministic. With `AI_PROVIDER=bedrock_mantle` a model on Amazon Bedrock Mantle, or with `AI_PROVIDER=anthropic` a Claude model on the Anthropic API ([below](#anthropic-api)), reads the tech's note and drives the same tools the MCP server exposes. This page explains why a small model is enough, what it does and does not do, what a call costs, and how to measure it.

## Why a 20B model is enough

The model is not asked to be an OTDR expert or to do arithmetic. The code already does the hard parts:

| Job | Who does it |
|---|---|
| Read the `.sor`, find events, the end, the launch cable | code (`src/sor`, `src/trace`) |
| Match the as-built route from cable ID and locations | code (`src/plant`) |
| Display meters to fiber to sheath to ground; slack, risers, coils, helix, IOR, calibration | code (`src/locate`) |
| Pick the fault against the as-built (far-end equipment, dissimilar-fiber splices, launch) | code (`locate_fault`) |
| Read the tech's note; decide whether it names a specific event, distance, route or launch | **model** |
| Choose between candidates the tools return | **model** |
| Explain the answer in plain words, quoting the tools' numbers | **model** |

`locate_fault` returns `report_location_args`, the exact arguments of the final answer, so the common path is two calls: `locate_fault`, then `report_location` with those values copied. `openai.gpt-oss-20b` is trained for tool calling and handles that reliably; the extra reasoning a 120B model brings matters only when the note contradicts the file (a different strand, "no launch cable", "the break is after the second splice").

The model cannot make the answer worse silently:

- tool arguments are validated with zod; errors go back to the model as tool output, and count as `invalidToolCalls`;
- for the agent, `locate_event` takes a trace `event_id` only (no free distance), so text in a file cannot steer it to an arbitrary point;
- `report_location` is accepted only if it equals the `report_location_args` of a locate result from the same run (route, span and structure exact, offset within 5 ft);
- the accepted pick is then checked against the deterministic `locate_fault` on the tech's route (or the route the file matches). If they differ, the **deterministic answer is returned first** with confidence `low`, the model's pick is only an `alternative`, and the response says `disagreement: true, fallback: true`;
- the answer text is always built from the tool output; the model's own words come back separately as `modelNote`, labelled as unchecked;
- if the model stops without a valid report, hits the step limit, is truncated twice, or runs past the deadline, the deterministic answer is returned with `fallback: true`.

## Tools the model sees

| Tool | Typical use |
|---|---|
| `locate_fault` | first call, nearly always |
| `locate_event` | the note names an event or a distance ("the event at 6.9 km"), or gives a launch length the analysis missed |
| `find_route` | `locate_fault` could not match a route; the note names a town, road or cabinet |
| `get_route` | check structure ids or describe the route |
| `analyze_trace` | list events (its fault pick is trace-only and marked preliminary) |
| `report_location` | the required final answer |

## Token budget

Measured on the eval cases (characters / 4):

| Part | Tokens |
|---|---:|
| System prompt | about 310 |
| Tool schemas (6 tools) | about 1,300 |
| User message (trace id, route, note) | about 90 |
| `locate_fault` result | 800 to 970 |
| `analyze_trace` result | 360 to 640 |
| `get_route` result | 730 to 1,120 |
| `find_route` result | about 150 |

A typical run is 2 model calls: about 1.7k input tokens on the first, about 2.7k on the second (the transcript is re-sent), plus 100 to 400 output tokens each (reasoning plus the tool call). Budget **about 5k tokens per ask**. The worst case allowed by `AGENT_MAX_STEPS=8` with every tool is about 15k. Nothing comes close to the model's context window; raw samples and file bytes never go to the model.

Per call, the output budget (`AGENT_MAX_OUTPUT_TOKENS`, default 4096) covers reasoning and the answer; reasoning effort is `AGENT_REASONING_EFFORT` (default `low`, which is enough for copying tool results). A truncated turn (`finish_reason: length`, or `status: incomplete`) is retried once at twice the budget, then the run falls back. The whole ask has a deadline (`AGENT_DEADLINE_MS`, default 90 s) and stops when the client disconnects.

## Chat Completions or Responses

`AGENT_API=chat` (default) uses `/v1/chat/completions` with `tools`, `role: "tool"` messages, `max_completion_tokens` and `reasoning_effort`. The model's chain of thought (`reasoning` on the assistant message) is passed back on tool-call turns and dropped after a final message, per the gpt-oss guidance. `AGENT_API=responses` uses `/v1/responses` with function tools, `store: false`, `include: ["reasoning.encrypted_content"]`, `reasoning.effort` and `max_output_tokens`; output items (reasoning included, ids kept) are re-sent as returned each turn, and reasoning is dropped after a final message. Both are stateless on the Bedrock side. The raw chain of thought is never shown to users. Try both in the eval; pick the one with fewer invalid calls and fallbacks for your model.

## Anthropic API

`AI_PROVIDER=anthropic` runs the same loop (`runAgent`) with a third driver, `src/agent/anthropic.ts`, over the Anthropic Messages API (`POST /v1/messages`, official `@anthropic-ai/sdk`). Tool dispatch, zod validation, the step limit, the per-call timeout, the deadline, retries, sanitizing, the `report_location` match, the cross-check against the deterministic answer and the response shape are shared, so everything in the list above holds unchanged. `api` in the answer and in `/v1/status` is `messages`.

| Setting | Effect on the request |
|---|---|
| `ANTHROPIC_MODEL` (default `claude-sonnet-5-5`) | `model`; any Claude model that takes adaptive thinking and `output_config.effort` |
| `AGENT_REASONING_EFFORT` (default `low`) | `output_config.effort`, with `thinking: {type: "adaptive"}`. `low` is enough for copying tool results; it is sent explicitly because the model's own default differs |
| `AGENT_MAX_OUTPUT_TOKENS` (default 4096) | `max_tokens`, thinking included. `stop_reason: max_tokens` is a truncated turn: retried once at twice the budget, then the fallback |
| `AGENT_TIMEOUT_MS`, `AGENT_RETRIES`, `AGENT_DEADLINE_MS`, `AGENT_MAX_STEPS` | as for Bedrock. SDK retries are off; the shared policy retries 429, 529 (overloaded), other 5xx and network errors with full jitter and `Retry-After`, never 4xx |
| `ANTHROPIC_BASE_URL` (default `https://api.anthropic.com`) | https only; plain http only on a loopback address with `AGENT_ALLOW_NON_AWS=true` (test doubles, refused in production) |

Wire details: custom tools from the same zod schemas, `tool_choice: auto` (current models refuse forced tool choice); every assistant turn is appended exactly as returned, thinking blocks and signatures included, and the transcript is never edited (append-only), as the API's thinking checks expect; all `tool_result` blocks of a turn go back in one user message, errors marked `is_error`; the system prompt and tools are fixed and the request sets top-level `cache_control`, so later turns of a run read the prefix from the prompt cache (usage counts cached input in `input_tokens`). `stop_reason: refusal` ends the run without running that turn's tools and returns the deterministic answer with the reason. Requests are not streamed: a turn is short and bounded by `AGENT_TIMEOUT_MS`. Server-side refusal fallbacks (a beta) are not turned on: the deterministic answer already covers a refusal.

**The key.** `ANTHROPIC_API_KEY`, or `ANTHROPIC_API_KEY_FILE` naming a file that holds it (read at startup, used when the variable is empty; the same pattern as `VETRO_TOKEN_FILE`). Startup fails with a clear error when `AI_PROVIDER=anthropic` and neither gives a key. The key is passed to the SDK as its only credential (no other environment variable or profile is read), is never logged (the SDK's own log level is pinned to `warn`), and `/v1/status` shows only `keySet`.

**Bedrock Mantle key from a file.** `BEDROCK_API_KEY_FILE` works the same way for `AI_PROVIDER=bedrock_mantle`: a file holding the Bedrock API key, read at startup only when `BEDROCK_API_KEY` is empty (the variable wins when both are set; the file is not opened). An empty or unreadable file stops startup with `BEDROCK_API_KEY_FILE is empty` / `cannot be read`, never echoing the key or the path. `/v1/status` shows only `keySet`, whichever way the key arrived.

- *Local development*: `ANTHROPIC_API_KEY=...` in your shell or in `.env` (gitignored).
- *Production*: keep the key in AWS Secrets Manager (or another secrets manager) and let the platform hand it to the process. On EKS, sync it with the External Secrets Operator or the Secrets Store CSI driver into the `backscatter-secrets` Secret as `ANTHROPIC_API_KEY` (the Deployment already loads that Secret with `envFrom`), or into the `backscatter-files` Secret mounted at `/run/secrets` with `ANTHROPIC_API_KEY_FILE=/run/secrets/anthropic-key` ([docs/eks.md](eks.md)). On ECS, a task definition `secrets` entry. With Docker Compose, a file in `./secrets` (mounted read-only at `/run/secrets`). No code change, and no secrets-manager SDK in the service.

Test it offline: `npx tsx src/cli.ts eval mock --provider anthropic` (the scripted models over `src/agent/anthropicMockServer.ts`, a strict Messages API double). The first real run, with your key: `ANTHROPIC_API_KEY=... npx tsx src/cli.ts eval run --provider anthropic claude-sonnet-5-5`.

## AI second opinion

An optional, advisory review of the trace pictures by a vision model on the Anthropic API (`POST /v1/traces/:id/review`, `bsx review`; [docs/api.md](api.md)). It never feeds `/v1/ask`, the fault, the verdict or the next steps.

| Setting | Effect |
|---|---|
| `REVIEW_ENABLED` (default `false`) | the operator opts in; also needs `AI_PROVIDER=anthropic` and the key. Bedrock Mantle never gets the review (the gpt-oss models read no images, and there is no text-only fallback) |
| `ANTHROPIC_REVIEW_MODEL` (default `claude-opus-5-5`, whatever `ANTHROPIC_MODEL` is) | `model` for the review; same name check. Fault finding (`/v1/ask`) keeps `ANTHROPIC_MODEL` (`claude-sonnet-5-5`) |
| `REVIEW_EFFORT` (default `medium`) | `output_config.effort`, with `thinking: {type: "adaptive"}` |
| `REVIEW_DEADLINE_MS` (default 60000) | the whole review, retries included (504 `review_timeout`) |
| `AGENT_MAX_OUTPUT_TOKENS` | `max_tokens` is the larger of this and 8192; a truncated answer is retried once at twice the budget |

One `messages.create` call: the system prompt as a text block with `cache_control`, then a user turn holding two base64 PNG image blocks (the overview, 1536 x 768, and the two ends, 1536 x 384, drawn by `src/report/trace-png.ts`) and one text block with the code's data as JSON (settings, the event list, the code's fault and result as context, the pixel to meter mapping of each panel, and the file's own text only under `untrusted_file_text`). The answer is constrained by `output_config.format` (`type: json_schema`): `{ "observations": [ { kind, x_m, from_m, to_m, near_event_id, severity, confidence, check_next, rationale } ] }`, every object closed and every field required. The SDK in use (1.3) supports `output_config.format`, so the tool-plus-nudge fallback is not needed. When the answer cannot be used (not JSON, or not the schema), one repair turn appends the answer as returned and says what was wrong; a second failure is `invalid_output`. `stop_reason: refusal` is `declined`. The model points and the code measures: see [docs/api.md](api.md#post-v1tracesidreview) for the snapping, the text cleaning and the cap.

```sh
npx tsx src/cli.ts eval review mock     # scripted reviewers (good, empty, injection, out of range, flood, distances,
                                        # verdict, refuse, bad JSON then repaired, always bad): all neutralized,
                                        # 0 invalid passes, /v1/ask byte-identical before and after
ANTHROPIC_API_KEY=... npx tsx src/cli.ts eval review run claude-sonnet-5-5 claude-opus-5-5
```

The live run scores seeded cases with known truth (an event of 0.3 to 1.2 dB hidden from both the list and the markers, the engine's natural misses near 0.9 dB, bends at 1550 and 1625 nm with the event masked, the ghost-of-moosehead and one-way gainer cases, the no-launch shots, a short-averaging shot) and the 44 clean cases. Bar: recall >= 70% on hidden events of 0.5 dB or more and >= 60% on all seeded cases, <= 0.3 false alarms ("check" or above, at no listed event) per clean trace, invalid output <= 2%, p95 latency <= 30 s. The live review eval (31 seeded cases and the 44 clean traces) found 100% of the hidden events of 0.5 dB or more on both models, but Sonnet raised 0.39 false alarms per clean trace (bar 0.3) and Opus 0.27, so `ANTHROPIC_REVIEW_MODEL` defaults to `claude-opus-5-5`. Fault finding (`ANTHROPIC_MODEL`) stays on `claude-sonnet-5-5`. Rerun both models with the command above after a model or prompt change.

## Running the eval

```sh
npx tsx src/cli.ts eval make        # 44 cases: 8 scenarios, ideal shot + strand / wavelength / seed / no-launch / far-end variants + the Downeast IOR trap
npx tsx src/cli.ts eval baseline    # deterministic, no LLM: the ceiling a model should reach
npx tsx src/cli.ts eval mock        # scripted fake models through the real loop (no network)
```

The first real run, with your key:

```sh
BEDROCK_API_KEY=... npx tsx src/cli.ts eval run openai.gpt-oss-20b openai.gpt-oss-120b
```

Options: `--api responses`, `--limit 10`, `--filter downeast`. `EVAL_MODELS` sets the default model list. `BEDROCK_MANTLE_BASE_URL` picks the region. Results: `eval/out/eval-agent-<time>.json` and `.md`, plus `eval/out/latest-agent.md`.

Current baseline:

| model | cases | hit rate | mean abs error ft | mean steps |
|---|---:|---:|---:|---:|
| deterministic | 44 | 100.0% (44/44) | 3 | 1 |

The mock run shows what the numbers look like: `mock-good` (copies `locate_fault`) matches the baseline at 2 steps and about 4.5k input tokens per case. `mock-explorer` skips `locate_fault` and trusts the trace-only pick from `analyze_trace`: on 21 of 44 cases that pick is wrong, every one of them is caught (`disagreements: 21`, `fallbacks: 21`), and the deterministic answer is returned instead, so its hit rate stays at 100%. Disagreements are the number to watch: they are what a real model would have got wrong without the cross-check.

## What to look for

- **Hit rate against the baseline.** A model should equal the baseline. Below it means the model chose a worse candidate or went around `locate_fault`. Read the per-case table: `reported` versus `truth`, and the judge's verdict.
- **Fallbacks and disagreements.** A fallback means the returned answer is the deterministic one. It happens when the model did not finish with a valid `report_location`, or when its pick disagreed (counted separately as a disagreement). A few are survivable (the answer is still right and flagged); many mean the model is not following the tool protocol at this size, or the step limit is too tight.
- **Invalid tool calls.** Schema trouble: wrong types, invented keys, trace ids retyped wrong. If one tool dominates, shorten or sharpen its description.
- **Mean steps.** 2 is ideal. Above 4 means the model is exploring; check which tools it calls.
- **The traps.** Downeast with the unit left at IOR 1.4600: the tools correct it; a model that "fixes" the distance itself would be rejected by the match check. Gainer: one-way splice losses across G.652.D to G.657.A1 splices are misleading; the tools correct them from the as-built fiber types. No-launch cases: the note says "no launch cable"; the model must not invent a launch length (passing `launch_m: 0` is fine).
- **Disagreements.** Legitimate when the note points at another event (the model's pick is still returned as `alternative`); otherwise a sign of confusion or of text in the file steering the model.
- **Latency and tokens.** p95 latency drives the tech's wait in the truck; tokens drive cost. Compare 20B and 120B on both before paying for the bigger one.
