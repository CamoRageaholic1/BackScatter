# Models

The agent is optional. With `AI_PROVIDER=off` every answer is deterministic. With `AI_PROVIDER=bedrock_mantle` a model on Amazon Bedrock Mantle, or with `AI_PROVIDER=anthropic` a Claude model on the Anthropic API ([below](#anthropic-api)), reads the tech's note and drives the same tools the MCP server exposes. This page explains why a small model is enough, what it does and does not do, what a call costs, and how to measure it. There are two separate uses of Claude models, with two different settings:

| Job | Setting | Model |
|---|---|---|
| Fault finding (`/v1/ask`, `bsx ask`) | `ANTHROPIC_MODEL` | `claude-sonnet-5-6` (default) |
| AI second opinion on the trace pictures (opt-in) | `ANTHROPIC_REVIEW_MODEL` | `claude-opus-5-6` (default; [why](#ai-second-opinion)) |

## Why a 20B model is enough

The model is not asked to be an OTDR expert or to do arithmetic. The code already does the hard parts:

| Job | Who does it |
|---|---|
| Read the `.sor`, find events, the end, the launch cable | code (`src/sor`, `src/trace`) |
| Pick the fault and say what kind of answer it is (a break only when the light ends short of the expected length) | code (`find_fault`) |
| Distances: display distance, distance past the launch cable, plus or minus; feet or meters | code (`src/tools/finding.ts`, `src/units.ts`) |
| Loss, reflectance, pass / fail verdict, next steps | code (grading, templates) |
| Read the tech's note; decide whether it names a specific event, an expected length or a launch cable | **model** |
| Choose between candidates the tools return | **model** |
| Explain the answer in plain words, quoting the tools' numbers | **model** |

`find_fault` returns `report_finding_args`, the exact arguments of the final answer, so the common path is two calls: `find_fault`, then `report_finding` with those values copied. `openai.gpt-oss-20b` is trained for tool calling and handles that reliably; the extra reasoning a 120B model brings matters only when the note contradicts the file (a different strand, "no launch cable", "the break is after the second splice").

The model cannot make the answer worse silently:

- tool arguments are validated with zod; errors go back to the model as tool output, and count as `invalidToolCalls`;
- `describe_event` takes a trace `event_id` only (no free distance), so text in a file cannot steer it to an arbitrary point;
- `report_finding` is accepted only if its `trace_id` and `event_id` equal the `report_finding_args` of a `find_fault` or `describe_event` result from the same run;
- the accepted pick is then checked against the deterministic `find_fault` at the caller's expected length. If they differ, the **deterministic answer is returned first** with confidence `low`, the model's pick is only an `alternative` (rebuilt with `describe_event`), and the response says `disagreement: true, fallback: true`;
- when the pick agrees, the answer, verdict, next steps and warnings are the deterministic `find_fault`'s, never the model's own tool call (the model chooses its tool arguments, so leaving out `expected_length_m` cannot weaken the verdict), and the model can only lower the confidence;
- the model never computes or converts a distance, and cannot choose the unit: the unit comes from the request (`units`) or `DEFAULT_UNITS`;
- the answer text is always built from the tool output; the model's own words come back separately as `modelNote`, labelled as unchecked and scrubbed of distances, losses, numbers and verdict words, and not shown at all when it repeats five words in a row of the file's own text, like the second opinion's text (`src/agent/model-text.ts`; event ids and wavelengths stay);
- if the model stops without a valid report, hits the step limit, is truncated twice, or runs past the deadline, the deterministic answer is returned with `fallback: true`.

## Tools the model sees

| Tool | Typical use |
|---|---|
| `find_fault` | first call, nearly always |
| `describe_event` | the note names an event ("the event at 6.9 km"); the tool takes the event id |
| `analyze_trace` | list events (its fault pick is trace-only and marked preliminary) |
| `report_finding` | the required final answer |

The workbench tools (grading, measuring, comparing, the cable batch) and `trace_plot` are for MCP clients only; the agent does not get them, and no tool sets labels or adds events.

## Token budget

Measured on the 44 eval cases (characters / 4, rounded):

| Part | Tokens |
|---|---:|
| System prompt | about 385 |
| Tool schemas (4 tools) | about 690 |
| User message (trace id, expected length, note) | about 90 |
| `find_fault` result | 390 to 790 |
| `analyze_trace` result | 390 to 860 |

A typical run is 2 model calls: about 1.2k input tokens on the first, about 2k on the second (the transcript is re-sent), plus 100 to 400 output tokens each (reasoning plus the tool call). Budget **about 4k tokens per ask**. The worst case allowed by `AGENT_MAX_STEPS=8` is a few times that. Nothing comes close to the model's context window; raw samples and file bytes never go to the model.

Per call, the output budget (`AGENT_MAX_OUTPUT_TOKENS`, default 4096) covers reasoning and the answer; reasoning effort is `AGENT_REASONING_EFFORT` (default `low`, which is enough for copying tool results). A truncated turn (`finish_reason: length`, or `status: incomplete`) is retried once at twice the budget, then the run falls back. The whole ask has a deadline (`AGENT_DEADLINE_MS`, default 90 s) and stops when the client disconnects.

## Chat Completions or Responses

`AGENT_API=chat` (default) uses `/v1/chat/completions` with `tools`, `role: "tool"` messages, `max_completion_tokens` and `reasoning_effort`. The model's chain of thought (`reasoning` on the assistant message) is passed back on tool-call turns and dropped after a final message, per the gpt-oss guidance. `AGENT_API=responses` uses `/v1/responses` with function tools, `store: false`, `include: ["reasoning.encrypted_content"]`, `reasoning.effort` and `max_output_tokens`; output items (reasoning included, ids kept) are re-sent as returned each turn, and reasoning is dropped after a final message. Both are stateless on the Bedrock side. The raw chain of thought is never shown to users. Try both in the eval; pick the one with fewer invalid calls and fallbacks for your model.

## Anthropic API

`AI_PROVIDER=anthropic` runs the same loop (`runAgent`) with a third driver, `src/agent/anthropic.ts`, over the Anthropic Messages API (`POST /v1/messages`, official `@anthropic-ai/sdk`). Tool dispatch, zod validation, the step limit, the per-call timeout, the deadline, retries, sanitizing, the `report_finding` match, the cross-check against the deterministic answer and the response shape are shared, so everything in the list above holds unchanged. `api` in the answer and in `/v1/status` is `messages`.

| Setting | Effect on the request |
|---|---|
| `ANTHROPIC_MODEL` (default `claude-sonnet-5-6`) | `model`; any Claude model that takes adaptive thinking and `output_config.effort` |
| `AGENT_REASONING_EFFORT` (default `low`) | `output_config.effort`, with `thinking: {type: "adaptive"}`. `low` is enough for copying tool results; it is sent explicitly because the model's own default differs |
| `AGENT_MAX_OUTPUT_TOKENS` (default 4096) | `max_tokens`, thinking included. `stop_reason: max_tokens` is a truncated turn: retried once at twice the budget, then the fallback |
| `AGENT_TIMEOUT_MS`, `AGENT_RETRIES`, `AGENT_DEADLINE_MS`, `AGENT_MAX_STEPS` | as for Bedrock. SDK retries are off; the shared policy retries 429, 529 (overloaded), other 5xx and network errors with full jitter and `Retry-After`, never 4xx |
| `ANTHROPIC_BASE_URL` (default `https://api.anthropic.com`) | https only; in production the host must be `api.anthropic.com` or named in `AI_ALLOWED_HOSTS`, otherwise startup is refused (the API key and file text go to this host); plain http only on a loopback address with `AGENT_ALLOW_NON_AWS=true` (test doubles, refused in production) |

Wire details: custom tools from the same zod schemas, `tool_choice: auto` (current models refuse forced tool choice); every assistant turn is appended exactly as returned, thinking blocks and signatures included, and the transcript is never edited (append-only), as the API's thinking checks expect; all `tool_result` blocks of a turn go back in one user message, errors marked `is_error`; the system prompt and tools are fixed and the request sets top-level `cache_control`, so later turns of a run read the prefix from the prompt cache (usage counts cached input in `input_tokens`). `stop_reason: refusal` ends the run without running that turn's tools and returns the deterministic answer with the reason. `stop_reason: schema_enforcement_failed` (Claude Sonnet 5.6 and Opus 5.6: the output never matched its schema) ends the run the same way, and its cut-off tool call never runs. Requests are not streamed: a turn is short and bounded by `AGENT_TIMEOUT_MS`. Server-side refusal fallbacks (a beta) are not turned on: the deterministic answer already covers a refusal.

**The key.** `ANTHROPIC_API_KEY`, or `ANTHROPIC_API_KEY_FILE` naming a file that holds it (read at startup, used when the variable is empty; the same pattern as `API_KEYS_FILE`). Startup fails with a clear error when `AI_PROVIDER=anthropic` and neither gives a key. The key is passed to the SDK as its only credential (no other environment variable or profile is read), is never logged (the SDK's own log level is pinned to `warn`), and `/v1/status` shows only `keySet`.

**Bedrock Mantle key from a file.** `BEDROCK_API_KEY_FILE` works the same way for `AI_PROVIDER=bedrock_mantle`: a file holding the Bedrock API key, read at startup only when `BEDROCK_API_KEY` is empty (the variable wins when both are set; the file is not opened). An empty or unreadable file stops startup with `BEDROCK_API_KEY_FILE is empty` / `cannot be read`, never echoing the key or the path. `/v1/status` shows only `keySet`, whichever way the key arrived.

- *Local development*: `ANTHROPIC_API_KEY=...` in your shell or in `.env` (gitignored).
- *Production*: keep the key in AWS Secrets Manager (or another secrets manager) and let the platform hand it to the process. On EKS, sync it with the External Secrets Operator or the Secrets Store CSI driver into the `backscatter-secrets` Secret as `ANTHROPIC_API_KEY` (the Deployment already loads that Secret with `envFrom`), or into the `backscatter-files` Secret mounted at `/run/secrets` with `ANTHROPIC_API_KEY_FILE=/run/secrets/anthropic-key` ([docs/eks.md](eks.md)). On ECS, a task definition `secrets` entry. With Docker Compose, a file in `./secrets` (mounted read-only at `/run/secrets`). No code change, and no secrets-manager SDK in the service.

Test it offline: `npx tsx src/cli.ts eval mock --provider anthropic` (the scripted models over `src/agent/anthropicMockServer.ts`, a strict Messages API double). The first real run, with your key: `ANTHROPIC_API_KEY=... npx tsx src/cli.ts eval run --provider anthropic claude-sonnet-5-6`.

## AI second opinion

An optional, advisory review of the trace pictures by a vision model on the Anthropic API (`POST /v1/traces/:id/review`, `bsx review`; [docs/api.md](api.md)). It never feeds `/v1/ask`, the fault, the verdict or the next steps.

| Setting | Effect |
|---|---|
| `REVIEW_ENABLED` (default `false`) | the operator opts in; also needs `AI_PROVIDER=anthropic` and the key. Bedrock Mantle never gets the review (the gpt-oss models read no images, and there is no text-only fallback) |
| `ANTHROPIC_REVIEW_MODEL` (default `claude-opus-5-6`, whatever `ANTHROPIC_MODEL` is) | `model` for the review; same name check. Fault finding (`/v1/ask`) keeps `ANTHROPIC_MODEL` (`claude-sonnet-5-6`) |
| `REVIEW_EFFORT` (default `medium`) | `output_config.effort`, with `thinking: {type: "adaptive"}` |
| `REVIEW_DEADLINE_MS` (default 60000) | the whole review, retries included (504 `review_timeout`) |
| `AGENT_MAX_OUTPUT_TOKENS` | `max_tokens` is the larger of this and 8192; a truncated answer is retried once at twice the budget |

One `messages.create` call: the system prompt as a text block with `cache_control`, then a user turn holding two base64 PNG image blocks (the overview, 1536 x 768, and the two ends, 1536 x 384, drawn by `src/report/trace-png.ts`) and one text block with the code's data as JSON (settings, the event list, the code's fault and result as context, the pixel to meter mapping of each panel, and the file's own text only under `untrusted_file_text`). The answer is constrained by `output_config.format` (`type: json_schema`): `{ "observations": [ { kind, x_m, from_m, to_m, near_event_id, severity, confidence, check_next, rationale } ] }`, every object closed and every field required. The SDK in use (1.20) supports `output_config.format`, so the tool-plus-nudge fallback is not needed. When the answer cannot be used (not JSON, or not the schema), one repair turn appends the answer as returned and says what was wrong; a second failure is `invalid_output`. `stop_reason: refusal` is `declined`. `stop_reason: schema_enforcement_failed` discards the answer and asks once more, with no repair turn; a second one is `invalid_output`. The model points and the code measures: see [docs/api.md](api.md#post-v1tracesidreview) for the snapping, the text cleaning and the cap.

**What it costs.** Each press of the page's button (or each `bsx review`, or each `POST /v1/traces/:id/review`) is one Anthropic call to `ANTHROPIC_REVIEW_MODEL` (Claude Opus by default) with two images; a second call happens only when the first answer needs the repair turn, was cut off at the token budget, or stopped with `schema_enforcement_failed` (failed calls are also retried, as for `/v1/ask`). A sample run in [docs/api.md](api.md#post-v1tracesidreview) used about 5,200 input tokens and 640 output tokens. It never runs by itself. The pictures alone (`bsx plot`, `GET /v1/traces/:id/plot.png`, the MCP `trace_plot` tool) make no model call and cost nothing.

```sh
npx tsx src/cli.ts eval review mock     # scripted reviewers (good, empty, injection, out of range, flood, distances,
                                        # verdict, refuse, bad JSON then repaired, always bad): all neutralized,
                                        # 0 invalid passes, /v1/ask byte-identical before and after
ANTHROPIC_API_KEY=... npx tsx src/cli.ts eval review run claude-sonnet-5-6 claude-opus-5-6
```

The live run scores seeded cases with known truth (an event of 0.3 to 1.2 dB hidden from both the list and the markers, the engine's natural misses near 0.9 dB, bends at 1550 and 1625 nm with the event masked, the ghost-of-moosehead and one-way gainer cases, the no-launch shots, a short-averaging shot) and the 44 clean cases. Bar: recall >= 70% on hidden events of 0.5 dB or more and >= 60% on all seeded cases, <= 0.3 false alarms ("check" or above, at no listed event) per clean trace, invalid output <= 2%, p95 latency <= 30 s. The live review eval (31 seeded cases and the 44 clean traces) found 100% of the hidden events of 0.5 dB or more on both models, but Sonnet raised 0.39 false alarms per clean trace (bar 0.3) and Opus 0.27, so the second opinion defaults to Opus. Those numbers were measured on `claude-sonnet-5-5` and `claude-opus-5-5`; the default is now the current Opus, `claude-opus-5-6`, which passed the same eval on 2026-12-22: 0.20 false alarms per clean trace (9 on the 44 clean traces), 100% of the hidden events of 0.5 dB or more, 90.3% of all seeded cases (28 of 31; it missed two one-way gainer cases and the short-averaging shot), 0% invalid output, p95 latency 8.7 s. It is one run, so a small difference from 5.5 can be chance. `claude-sonnet-5-6` has not been through this eval. Fault finding (`ANTHROPIC_MODEL`) stays on Sonnet, now `claude-sonnet-5-6`. Rerun both models with the command above after a model or prompt change.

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
| deterministic | 44 | 88.6% (39/44) | 304 | 1 |

A hit means both the display distance and the distance past the launch cable are within the case's tolerance. The 5 misses are the one-way "gainer" shots: a splice hidden behind a dissimilar-fiber junction, seen from one end. The code does not guess fiber types, so it cannot correct them from one trace; instead each is flagged "Possible gainer" at low confidence, with the advice to shoot from the other end and use the two-way average ([when not to go by it](multi-trace.md#bidirectional-average-bidirts)). The eval fails (exit code 1) if a miss is not flagged or a non-gainer case is flagged.

The mock run shows what the numbers look like: `mock-good` (copies the `find_fault` result) matches the baseline case for case at 2 steps and about 3.2k input tokens per case. The adversarial mocks (an injected report, an injected `describe_event`, a wrong event, mixed arguments, a dropped expected length, a model that never reports) must fall back or have their note withheld: that is what `test/agent*.test.ts` checks. Disagreements are the number to watch on a real model: they are what it would have got wrong without the cross-check.

## What to look for

- **Hit rate against the baseline.** A model should equal the baseline. Below it means the model chose a worse candidate or went around `find_fault`. Read the per-case table: `reported` versus `truth`, and the judge's verdict.
- **Fallbacks and disagreements.** A fallback means the returned answer is the deterministic one. It happens when the model did not finish with a valid `report_finding`, or when its pick disagreed (counted separately as a disagreement). A few are survivable (the answer is still right and flagged); many mean the model is not following the tool protocol at this size, or the step limit is too tight.
- **Invalid tool calls.** Schema trouble: wrong types, invented keys, trace ids retyped wrong. If one tool dominates, shorten or sharpen its description.
- **Mean steps.** 2 is ideal. Above 4 means the model is exploring; check which tools it calls.
- **The traps.** Downeast with the unit left at IOR 1.4600 (the IOR, index of refraction, sets how the unit turns light travel time into distance): distances are read as the unit shows them, and a model that "fixes" a distance itself would be rejected by the match check. Gainer: a one-way loss across a junction of two different fibers is misleading; the answer flags it ("Possible gainer") and says to shoot from the other end. No-launch cases: the note says "no launch cable"; the model must not invent a launch length.
- **Disagreements.** Legitimate when the note points at another event (the model's pick is still returned as `alternative`); otherwise a sign of confusion or of text in the file steering the model.
- **Latency and tokens.** p95 latency drives the tech's wait in the truck; tokens drive cost. Compare 20B and 120B on both before paying for the bigger one.
