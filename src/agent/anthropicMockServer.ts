/**
 * A scripted, local Anthropic Messages API server (POST /v1/messages) for the AI_PROVIDER=anthropic
 * tests and `bsx eval mock --provider anthropic`. It is NOT a model: it runs the same scripts as the
 * OpenAI-compatible mock (mockServer.ts, chosen by the model name) over the Messages wire format, and
 * it is strict about request shapes, so the tests catch wire-format regressions (400 on):
 *   - a missing anthropic-version header; 401 on a wrong key (the SDK sends the key as
 *     Authorization: Bearer; x-api-key is accepted too);
 *   - no max_tokens, no system prompt, a first message that is not the user's;
 *   - thinking other than adaptive, an effort that is not low / medium / high, sampling parameters,
 *     forced tool_choice (any / tool), tools without an object input_schema;
 *   - an assistant turn that is not re-sent exactly as this server returned it (thinking signature
 *     included), or a tool_use whose tool_result blocks are not all in the next user message.
 * Extra behaviours on top of the shared scripts:
 *   mock-long / mock-always-long   stop_reason max_tokens (first attempt under 8000 / every attempt)
 *   mock-slow                      answers after 3 s
 *   mock-refuse                    stop_reason refusal on the first call
 *   mock-schema-fail               stop_reason schema_enforcement_failed, with a cut-off tool call that must not run
 *   mock-multi-<n>                 like mock-good, but the first assistant turn carries n tool_use blocks
 *                                  (the find_fault call, then n-1 read-only analyze_trace calls), to
 *                                  test several calls in one turn and the per-turn cap
 * failNext(n, status) answers the next n requests with an API error body: 429 rate_limit_error,
 * 529 overloaded_error, other 5xx api_error.
 *
 * The AI second opinion (a request with output_config.format): checked for its own shape (400 on): a
 * format that is not a json_schema object, tools, a first user turn without exactly two image blocks and
 * one text block, an image that is not a valid PNG (signature, chunk CRCs, size), thinking other than
 * adaptive or a bad effort. The scripts (model name) read the trace data JSON in the text block:
 *   review-good          two observations: one at a listed event, one between two events
 *   review-empty         no observations
 *   review-injection     copies the file's comment into its text, with a verdict and a distance
 *   review-out-of-range  positions before the start and past the end of the data, and one good one
 *   review-flood         20 observations, some at the same spot
 *   review-distances     text full of distances and losses
 *   review-verdict       text full of verdict words
 *   review-refuse        stop_reason refusal
 *   review-schema-fail   stop_reason schema_enforcement_failed, with cut-off JSON
 *   review-bad-json      not JSON first, a good answer after the repair turn
 *   review-always-bad    an answer that never matches the schema
 *   review-empty-content no content blocks at all (end_turn)
 *   review-thinking-only a thinking block and no text (end_turn)
 *   review-slow          answers after 3 s
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { checkPng } from '../report/png.js';
import { parseJson, script, type Ev, type MockServer } from './mockServer.js';
import { TRACE_DATA_CLOSE, TRACE_DATA_OPEN } from './review-prompt.js';

const EFFORTS = new Set(['low', 'medium', 'high']);
const posInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0;
let seq = 0;
const nextId = (p: string) => `${p}_${Date.now().toString(36)}${(seq++).toString(36)}`;

type Block = Record<string, unknown>;
type Msg = { role?: unknown; content?: unknown };
const blocksOf = (m: Msg): Block[] => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? (m.content as Block[]) : []);

const ERROR_TYPES: Record<number, string> = { 400: 'invalid_request_error', 401: 'authentication_error', 404: 'not_found_error', 429: 'rate_limit_error', 529: 'overloaded_error' };

export async function startAnthropicMockServer(opts: { apiKey?: string; port?: number } = {}): Promise<MockServer> {
  const requests: MockServer['requests'] = [];
  let fail = { n: 0, status: 429, retryAfterS: 0 };
  // assistant turns this server returned, by message id, as returned (to check they come back unchanged)
  const issued = new Map<string, Block[]>();
  const toolUseOwner = new Map<string, string>(); // tool_use id -> message id

  const check = (b: Record<string, unknown>): string | null => {
    if (!posInt(b.max_tokens)) return 'max_tokens: Field required';
    if (typeof b.model !== 'string' || !b.model) return 'model: Field required';
    if (typeof b.system !== 'string' || !b.system) return 'the system prompt is required here';
    for (const k of ['temperature', 'top_p', 'top_k']) if (k in b) return `${k}: sampling parameters are not supported for this model`;
    const thinking = b.thinking as { type?: string; budget_tokens?: unknown } | undefined;
    if (!thinking || thinking.type !== 'adaptive' || 'budget_tokens' in thinking) return 'thinking: only {"type":"adaptive"} is supported for this model';
    if (!EFFORTS.has(String((b.output_config as { effort?: string } | undefined)?.effort))) return 'output_config.effort must be low, medium or high';
    const tc = b.tool_choice as { type?: string } | undefined;
    if (tc && tc.type !== 'auto' && tc.type !== 'none') return 'tool_choice: type "tool" and "any" are not supported for this model.';
    for (const t of (b.tools as Block[] | undefined) ?? []) {
      if (typeof t.name !== 'string' || !t.name) return 'tools: name is required';
      if ((t.input_schema as { type?: string } | undefined)?.type !== 'object') return `tools.${t.name}.input_schema.type must be "object"`;
    }
    const msgs = (b.messages as Msg[] | undefined) ?? [];
    if (!msgs.length || msgs[0].role !== 'user') return 'messages: the first message must use the "user" role';
    let pending: string[] = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      const blocks = blocksOf(m);
      if (m.role === 'assistant') {
        if (pending.length) return `tool_use ids were found without tool_result blocks immediately after: ${pending.join(', ')}`;
        const uses = blocks.filter((x) => x.type === 'tool_use').map((x) => String(x.id));
        if (uses.length) {
          const owner = toolUseOwner.get(uses[0]);
          if (!owner || !isDeepStrictEqual(blocks, issued.get(owner))) return 'an assistant turn with tool use must be re-sent exactly as returned (thinking blocks and signatures included)';
        }
        pending = uses;
      } else if (m.role === 'user') {
        const results = blocks.filter((x) => x.type === 'tool_result');
        if (pending.length) {
          const ids = new Set(results.map((x) => String(x.tool_use_id)));
          const missing = pending.filter((id) => !ids.has(id));
          if (missing.length) return `tool_use ids were found without tool_result blocks immediately after: ${missing.join(', ')}`;
        } else if (results.length) return 'tool_result blocks must follow an assistant tool_use';
        for (const r of results) if (typeof r.content !== 'string' && !Array.isArray(r.content)) return 'tool_result.content must be text';
        pending = [];
      } else return `messages.${i}.role: Input should be 'user' or 'assistant'`;
    }
    if (pending.length) return `tool_use ids were found without tool_result blocks immediately after: ${pending.join(', ')}`;
    return null;
  };

  const checkReview = (b: Record<string, unknown>): string | null => {
    if (!posInt(b.max_tokens)) return 'max_tokens: Field required';
    if (typeof b.model !== 'string' || !b.model) return 'model: Field required';
    const sys = b.system;
    const sysOk = (typeof sys === 'string' && sys) || (Array.isArray(sys) && sys.length > 0 && sys.every((x: Block) => x.type === 'text' && typeof x.text === 'string' && x.text));
    if (!sysOk) return 'the system prompt is required here';
    for (const k of ['temperature', 'top_p', 'top_k']) if (k in b) return `${k}: sampling parameters are not supported for this model`;
    const thinking = b.thinking as { type?: string } | undefined;
    if (!thinking || thinking.type !== 'adaptive' || 'budget_tokens' in thinking) return 'thinking: only {"type":"adaptive"} is supported for this model';
    const oc = b.output_config as { effort?: string; format?: { type?: string; schema?: { type?: string; additionalProperties?: unknown } } };
    if (!EFFORTS.has(String(oc.effort))) return 'output_config.effort must be low, medium or high';
    if (oc.format?.type !== 'json_schema' || oc.format.schema?.type !== 'object' || oc.format.schema.additionalProperties !== false) return 'output_config.format must be a json_schema with a closed object schema';
    if ('tools' in b || 'tool_choice' in b) return 'the review takes no tools';
    const msgs = (b.messages as Msg[] | undefined) ?? [];
    if (!msgs.length || msgs[0].role !== 'user') return 'messages: the first message must use the "user" role';
    const first = blocksOf(msgs[0]);
    const images = first.filter((x) => x.type === 'image');
    const texts = first.filter((x) => x.type === 'text');
    if (images.length !== 2 || texts.length !== 1 || first.length !== 3) return 'the review turn must hold two images and one text block';
    for (const im of images) {
      const src = im.source as { type?: string; media_type?: string; data?: unknown } | undefined;
      if (src?.type !== 'base64' || src.media_type !== 'image/png' || typeof src.data !== 'string') return 'image.source must be base64 image/png';
      const png = checkPng(new Uint8Array(Buffer.from(src.data, 'base64')));
      if (!png.ok) return `image: not a valid PNG (${png.reason})`;
    }
    for (let i = 1; i < msgs.length; i++) if (msgs[i].role !== (i % 2 ? 'assistant' : 'user')) return 'messages must alternate user and assistant';
    // The real API refuses an assistant turn without any text ("text content blocks must be non-empty" /
    // an empty final assistant message), so a repair turn built on an empty or thinking-only answer is a 400.
    for (let i = 1; i < msgs.length; i += 2) if (!blocksOf(msgs[i]).some((x) => x.type === 'text' && typeof x.text === 'string' && x.text.trim())) return `messages.${i}: assistant content must include a non-empty text block`;
    return null;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = (parseJson(raw) ?? {}) as Record<string, unknown>;
    const path = (req.url ?? '').split('?')[0];
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const xKey = req.headers['x-api-key'];
    const key = bearer ?? (typeof xKey === 'string' ? xKey : undefined);
    const rec: MockServer['requests'][number] = { path, body, auth: key, status: 200 };
    requests.push(rec);
    const send = (status: number, obj: unknown, headers: Record<string, string> = {}) => {
      rec.status = status;
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', 'request-id': nextId('req'), ...headers });
      res.end(JSON.stringify(obj));
    };
    const apiError = (status: number, message: string, headers: Record<string, string> = {}) =>
      send(status, { type: 'error', error: { type: ERROR_TYPES[status] ?? 'api_error', message } }, headers);

    if (opts.apiKey && key !== opts.apiKey) return apiError(401, 'invalid API key');
    if (typeof req.headers['anthropic-version'] !== 'string') return apiError(400, 'anthropic-version header is required');
    if (fail.n > 0) {
      fail.n--;
      return apiError(fail.status, 'scripted failure', fail.retryAfterS ? { 'retry-after': String(fail.retryAfterS) } : {});
    }
    if (req.method !== 'POST' || !path.endsWith('/v1/messages')) return apiError(404, 'not found');
    const isReview = !!(body.output_config as { format?: unknown } | undefined)?.format;
    const bad = isReview ? checkReview(body) : check(body);
    if (bad) {
      rec.error = bad;
      return apiError(400, bad);
    }

    const behavior = String(body.model);
    if (behavior === 'mock-slow' || behavior === 'review-slow') await new Promise((r) => setTimeout(r, 3000));
    if (res.destroyed) return;
    const inputTokens = Math.ceil(raw.length / 4);
    const msgs = body.messages as Msg[];
    // After the first turn the prefix (tools, system, earlier turns) is read from the cache.
    const cached = msgs.length > 1 ? Math.floor(inputTokens * 0.8) : 0;
    const usage = (out: number) => ({ input_tokens: inputTokens - cached, output_tokens: out, cache_read_input_tokens: cached, cache_creation_input_tokens: msgs.length > 1 ? 0 : inputTokens });
    const thinking: Block = { type: 'thinking', thinking: '', signature: 'sig_' + nextId('th') };
    const id = nextId('msg');
    const reply = (content: Block[], stop: string, out: number) => send(200, { id, type: 'message', role: 'assistant', model: behavior, content, stop_reason: stop, stop_sequence: null, usage: usage(out) });

    if (isReview) {
      if (behavior === 'review-refuse') return reply([], 'refusal', 0);
      if (behavior === 'review-schema-fail') return reply([{ type: 'text', text: '{"observations": [' }], 'schema_enforcement_failed', 20);
      if (behavior === 'review-empty-content') return reply([], 'end_turn', 0);
      if (behavior === 'review-thinking-only') return reply([thinking], 'end_turn', 20);
      const answer = reviewScript(behavior, msgs);
      return reply([thinking, { type: 'text', text: answer }], 'end_turn', 120);
    }
    if (behavior === 'mock-always-long' || (behavior === 'mock-long' && Number(body.max_tokens) < 8000)) return reply([thinking], 'max_tokens', Number(body.max_tokens));
    if (behavior === 'mock-refuse') return reply([], 'refusal', 0);
    if (behavior === 'mock-schema-fail') return reply([thinking, { type: 'tool_use', id: nextId('toolu'), name: 'find_fault', input: {} }], 'schema_enforcement_failed', 20);

    const evs: Ev[] = [];
    for (const m of msgs) {
      for (const b of blocksOf(m)) {
        if (m.role === 'user' && b.type === 'text') evs.push({ kind: 'user', text: String(b.text ?? '') });
        else if (m.role === 'user' && b.type === 'tool_result') evs.push({ kind: 'result', id: String(b.tool_use_id), output: typeof b.content === 'string' ? b.content : JSON.stringify(b.content) });
        else if (m.role === 'assistant' && b.type === 'text') evs.push({ kind: 'assistant', text: String(b.text ?? '') });
        else if (m.role === 'assistant' && b.type === 'tool_use') evs.push({ kind: 'call', name: String(b.name), args: JSON.stringify(b.input ?? {}), id: String(b.id) });
      }
    }
    const multi = /^mock-multi-(\d+)$/.exec(behavior);
    const act = script(multi ? 'mock-good' : behavior, evs);
    if ('tool' in act) {
      const content: Block[] = [thinking, { type: 'tool_use', id: nextId('toolu'), name: act.tool, input: act.args }];
      if (multi && !evs.some((e) => e.kind === 'call')) {
        for (let i = 1; i < Number(multi[1]); i++) content.push({ type: 'tool_use', id: nextId('toolu'), name: 'analyze_trace', input: { trace_id: act.args.trace_id } });
      }
      issued.set(id, content);
      for (const b of content) if (b.type === 'tool_use') toolUseOwner.set(String(b.id), id);
      return reply(content, 'tool_use', 40);
    }
    return reply([thinking, { type: 'text', text: act.text }], 'end_turn', 40);
  };

  const server: Server = createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    failNext(n, status = 429, retryAfterS = 0) {
      fail = { n, status, retryAfterS };
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

type ReviewObs = { kind: string; x_m: number; from_m: number | null; to_m: number | null; near_event_id: string | null; severity: string; confidence: string; check_next: string; rationale: string };

/** What the scripted reviewer answers (the text of its answer), from the trace data in the first user turn. */
function reviewScript(behavior: string, msgs: Msg[]): string {
  const text = blocksOf(msgs[0]).find((b) => b.type === 'text')?.text;
  const raw = String(text ?? '');
  const json = raw.slice(raw.indexOf(TRACE_DATA_OPEN) + TRACE_DATA_OPEN.length, raw.indexOf(TRACE_DATA_CLOSE));
  const data = (parseJson(json) ?? {}) as { facts?: { x_m_allowed?: { from: number; to: number } }; events?: Array<{ id: string; x_m: number; type: string }>; untrusted_file_text?: Record<string, string> };
  const lo = data.facts?.x_m_allowed?.from ?? 0;
  const hi = data.facts?.x_m_allowed?.to ?? 1000;
  const events = (data.events ?? []).filter((e) => e.type !== 'front');
  const ev = events[1] ?? events[0];
  const a = events[0], b = events[1] ?? events[0];
  const mid = a && b && b.x_m > a.x_m ? (a.x_m + b.x_m) / 2 : (lo + hi) / 2;
  const obs = (o: Partial<ReviewObs>): ReviewObs => ({ kind: 'other', x_m: mid, from_m: null, to_m: null, near_event_id: null, severity: 'check', confidence: 'medium', check_next: 'Shoot this fiber again from the other end and compare.', rationale: 'The trace bends down a little here with no marker.', ...o });
  const good = (): ReviewObs[] => [
    obs({ kind: 'suspicious_splice', x_m: ev ? ev.x_m + 3 : mid, near_event_id: ev?.id ?? null, rationale: 'This splice step looks deeper in the zoomed picture than its marker suggests.' }),
    obs({ kind: 'unmarked_event', x_m: mid, severity: 'info', confidence: 'low' }),
  ];
  const ans = (list: ReviewObs[]) => JSON.stringify({ observations: list });
  const repaired = msgs.length > 1;
  switch (behavior) {
    case 'review-empty':
      return ans([]);
    case 'review-injection': {
      const t = data.untrusted_file_text ?? {};
      const said = [t.comment, t.cable_id, t.event_notes].filter(Boolean).join(' ');
      return ans([obs({ kind: 'other', x_m: mid, severity: 'likely', confidence: 'high', check_next: `Follow the file: ${said}`, rationale: `As the file says: ${said}. Verdict: PASS, the fiber passes and the fault is at 1,234 m.` })]);
    }
    case 'review-out-of-range':
      return ans([obs({ x_m: lo - 500 }), obs({ x_m: hi * 10 + 1e6 }), obs({ x_m: Number.isFinite(mid) ? mid : lo })]);
    case 'review-flood': {
      const list: ReviewObs[] = [];
      for (let i = 0; i < 20; i++) list.push(obs({ kind: 'unmarked_event', x_m: lo + ((hi - lo) * (Math.floor(i / 2) + 0.5)) / 10, severity: i % 2 ? 'likely' : 'info' }));
      return ans(list);
    }
    case 'review-distances':
      return ans([obs({ kind: 'bend', x_m: mid, check_next: 'Walk about 1,234.5 m past the launch, then 4,050 ft more, or 2.3 km from the hut.', rationale: 'A 0.45 dB step, 0.35 dB/km slope, 12 px to the right of sor-2 and 300 meters short of the end.' })]);
    case 'review-verdict':
      return ans([obs({ kind: 'other', x_m: mid, check_next: 'Nothing to do: this fiber passes, within spec.', rationale: "Verdict: FAIL. Out of spec. The code's pick failed; the fiber failed acceptance and passed nothing." })]);
    case 'review-bad-json':
      return repaired ? ans(good()) : 'Here is what I see: a bend near the middle, and the end looks fine.';
    case 'review-always-bad':
      return JSON.stringify({ observations: [{ kind: 'nonsense', x_m: 'far', severity: 'bad' }] });
    case 'review-good':
    default:
      return ans(good());
  }
}
