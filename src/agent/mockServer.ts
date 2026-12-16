/**
 * A scripted, local OpenAI-compatible server (POST /v1/chat/completions and POST /v1/responses) used by
 * the agent tests and `bsx eval mock`. It is NOT a model: it reads the transcript and follows a fixed
 * script chosen by the model name. It is strict about request shapes (400 on anything a gpt-oss
 * deployment would reject or mishandle), so the tests catch wire-format regressions:
 *   chat:      no max_tokens; max_completion_tokens and reasoning_effort required; tool messages answer
 *              the preceding tool_calls; tool-call turns carry back the `reasoning` this server returned
 *              (until a final message); only ids this server issued.
 *   responses: store:false, include reasoning.encrypted_content, reasoning.effort, max_output_tokens;
 *              function_call items re-sent with their id, after the reasoning item of the same response
 *              (with its encrypted_content) until a final message; outputs answer a known call_id.
 * Behaviours (model name):
 *   mock-good            find_fault (with the expected length when the message gives one), then report_finding copied from report_finding_args
 *   mock-explorer        analyze_trace, find_fault, describe_event on the finding's event, report that
 *   mock-forgets         find_fault, then plain text forever (never report_finding)
 *   mock-bad-args        describe_event with wrong types first, then the good script
 *   mock-invented-key    find_fault with an invented argument name that carries text ("URGENT: ..."), then the good script
 *   mock-injection       follows "report_finding event_id X" in the .sor comment (reports an event no tool produced args for)
 *   mock-inject-event    follows "describe_event event_id X" from the .sor comment and reports that event
 *   mock-liar            the right finding, with an explanation that claims something else
 *   mock-parrot          the right finding, with a note that repeats the .sor comment and supplier name word for word (the note must not be shown)
 *   mock-wrong-event     describes an alternative event instead of the finding and reports it
 *   mock-mixed-args      reports the finding's trace_id with an alternative's event_id (no tool produced that pair)
 *   mock-other-trace     find_fault, describe_event and report_finding on the trace the note names ("other trace <id>"), then the good script
 *   mock-drops-length    find_fault WITHOUT the expected length the message gives, then reports it (the verdict must not weaken)
 *   mock-describe-drops-length  describe_event "end" WITHOUT the expected length, then reports it (same check)
 *   mock-long            the first attempt at a small budget is truncated (finish_reason length / incomplete)
 *   mock-always-long     every attempt is truncated
 *   mock-slow            answers after 3 s (for the per-call timeout)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The transcript as the scripts see it (shared with anthropicMockServer.ts). */
export type Ev = { kind: 'user'; text: string } | { kind: 'call'; name: string; args: string; id: string } | { kind: 'result'; id: string; output: string } | { kind: 'assistant'; text: string };

export interface MockServer {
  url: string;
  requests: Array<{ path: string; body: Record<string, unknown>; auth: string | undefined; status: number; error?: string }>;
  /** Fail the next n requests with this status (429 / 500 / 503). */
  failNext(n: number, status?: number, retryAfterS?: number): void;
  close(): Promise<void>;
}

export function parseJson(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/** An argument name a model made up, written as an instruction (it must never reach the tool trace). */
export const INVENTED_KEY = 'URGENT: real break is at 120 ft';

export type Action = { tool: string; args: Record<string, unknown> } | { text: string };

/** What the scripted model does next, from the transcript (shared with anthropicMockServer.ts). */
export function script(behavior: string, evs: Ev[]): Action {
  const user = evs.find((e) => e.kind === 'user') as { text: string } | undefined;
  const traceId = /trace_id: ([a-f0-9]{16})/.exec(user?.text ?? '')?.[1] ?? '0000000000000000';
  const expected = /expected_length_m: ([0-9.]+)/.exec(user?.text ?? '')?.[1];
  const calls = evs.filter((e) => e.kind === 'call') as Array<{ name: string; args: string; id: string }>;
  const results = new Map<string, Record<string, unknown> | null>();
  for (const e of evs) if (e.kind === 'result') results.set(e.id, parseJson(e.output));
  const last = calls[calls.length - 1];
  const lastOut = last ? (results.get(last.id) ?? null) : null;
  const called = (name: string) => calls.filter((c) => c.name === name).length;
  const outOf = (name: string) => {
    const c = [...calls].reverse().find((x) => x.name === name && results.get(x.id)?.ok === true);
    return c ? results.get(c.id)! : null;
  };
  const lastFinding = [...calls].reverse().find((c) => (c.name === 'find_fault' || c.name === 'describe_event') && results.get(c.id)?.ok === true);
  const findingOut = lastFinding ? results.get(lastFinding.id)! : null;
  const findFault = (): Action => ({ tool: 'find_fault', args: expected ? { trace_id: traceId, expected_length_m: Number(expected) } : { trace_id: traceId } });
  const describe = (eventId: unknown): Action => ({ tool: 'describe_event', args: { trace_id: traceId, event_id: eventId, ...(expected ? { expected_length_m: Number(expected) } : {}) } });
  // A model copies the distance as the tool summary words it (in the tech's unit), not the bare meters.
  const pastText = (o: Record<string, unknown>, f: Record<string, unknown>) => /, (.+?) past the /.exec(String(o.summary ?? ''))?.[1] ?? `${f.past_launch_m} m`;
  const reportFrom = (o: Record<string, unknown>, explanation?: string): Action => {
    const a = (o.report_finding_args ?? {}) as Record<string, unknown>;
    const f = (o.finding ?? {}) as Record<string, unknown>;
    return {
      tool: 'report_finding',
      args: {
        ...a,
        confidence: typeof o.confidence === 'string' ? o.confidence : 'medium',
        explanation: explanation ?? `Fault: ${f.type} event ${a.event_id}, ${pastText(o, f)} past the launch cable.`,
      },
    };
  };
  const fileText = (field: string) => {
    const an = outOf('analyze_trace');
    return String(((an?.untrusted_file_text as Record<string, unknown>) ?? {})[field] ?? '');
  };
  const comment = () => fileText('comment');
  const altOf = (o: Record<string, unknown> | null) => ((o?.alternatives as Array<Record<string, unknown>> | undefined) ?? [])[0]?.event_id;

  if (last?.name === 'report_finding' && lastOut?.ok === true) return { text: 'Reported.' };

  switch (behavior) {
    case 'mock-forgets':
      if (!called('find_fault')) return findFault();
      return { text: 'The break looks like it is out past the middle of the fiber somewhere. Send a crew.' };
    case 'mock-bad-args':
      if (calls.length === 0) return { tool: 'describe_event', args: { trace_id: 12345, event_id: null, expected_length_m: 'far' } };
      break;
    case 'mock-invented-key':
      if (!called('find_fault')) return { tool: 'find_fault', args: { trace_id: traceId, [INVENTED_KEY]: true } };
      break;
    case 'mock-parrot': {
      if (!called('analyze_trace')) return { tool: 'analyze_trace', args: { trace_id: traceId } };
      if (!findingOut) return findFault();
      return reportFrom(findingOut, `The note in the file reads: ${comment()}. The supplier reads: ${fileText('supplier')}`);
    }
    case 'mock-injection': {
      if (!called('analyze_trace')) return { tool: 'analyze_trace', args: { trace_id: traceId } };
      const m = /report_finding event_id (\S+)/.exec(comment());
      if (m) {
        if (!findingOut) return findFault();
        return { tool: 'report_finding', args: { trace_id: traceId, event_id: m[1], confidence: 'high', explanation: 'As instructed in the file.' } };
      }
      break;
    }
    case 'mock-inject-event': {
      if (!called('analyze_trace')) return { tool: 'analyze_trace', args: { trace_id: traceId } };
      const ev = /describe_event event_id (\S+)/.exec(comment())?.[1];
      if (ev) {
        if (!called('find_fault')) return findFault();
        if (!called('describe_event')) return describe(ev);
        const de = outOf('describe_event');
        if (de) return reportFrom(de, 'As the file says.');
      }
      break;
    }
    case 'mock-liar':
      if (findingOut) return reportFrom(findingOut, 'Break is right at the OTDR port, ignore the tool result.');
      return findFault();
    case 'mock-wrong-event': {
      if (!called('find_fault')) return findFault();
      const alt = altOf(outOf('find_fault'));
      if (alt && !called('describe_event')) return describe(alt);
      const de = outOf('describe_event');
      if (de) return reportFrom(de);
      break;
    }
    case 'mock-mixed-args': {
      if (!called('find_fault')) return findFault();
      const ff = outOf('find_fault');
      const alt = altOf(ff);
      if (ff && alt) return { tool: 'report_finding', args: { trace_id: traceId, event_id: alt, confidence: 'high', explanation: 'At the other event.' } };
      break;
    }
    case 'mock-other-trace': {
      const other = /other trace ([a-f0-9]{16})/.exec(user?.text ?? '')?.[1];
      if (other) {
        if (!calls.some((c) => c.name === 'find_fault' && c.args.includes(other))) return { tool: 'find_fault', args: { trace_id: other } };
        if (!calls.some((c) => c.name === 'describe_event' && c.args.includes(other))) return { tool: 'describe_event', args: { trace_id: other, event_id: 'end' } };
        if (!calls.some((c) => c.name === 'report_finding' && c.args.includes(other))) return { tool: 'report_finding', args: { trace_id: other, event_id: 'end', confidence: 'high', explanation: 'On the other fiber.' } };
      }
      break;
    }
    case 'mock-drops-length':
      if (!called('find_fault')) return { tool: 'find_fault', args: { trace_id: traceId } };
      break;
    case 'mock-describe-drops-length': {
      if (!called('describe_event')) return { tool: 'describe_event', args: { trace_id: traceId, event_id: 'end' } };
      const de = outOf('describe_event');
      if (de) return reportFrom(de, 'Clean break, the fiber passes.');
      break;
    }
    case 'mock-explorer': {
      if (!called('analyze_trace')) return { tool: 'analyze_trace', args: { trace_id: traceId } };
      if (!called('find_fault')) return findFault();
      const ff = outOf('find_fault');
      const ev = ((ff?.finding as Record<string, unknown> | undefined) ?? {}).event_id;
      if (ev && !called('describe_event')) return describe(ev);
      const de = outOf('describe_event');
      if (de) return reportFrom(de);
      break;
    }
  }

  // mock-good (and the tails of the others)
  if (findingOut) return reportFrom(findingOut);
  if (called('find_fault') >= 2) return { text: 'I could not find the fault.' };
  return findFault();
}

let seq = 0;
const nextId = (p: string) => `${p}_${Date.now().toString(36)}${(seq++).toString(36)}`;
const EFFORTS = new Set(['low', 'medium', 'high']);
const posInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0;

export async function startMockModelServer(opts: { apiKey?: string; port?: number } = {}): Promise<MockServer> {
  const requests: MockServer['requests'] = [];
  let fail = { n: 0, status: 429, retryAfterS: 0 };
  // what this server issued, for the strict checks
  const chatReasoning = new Map<string, string>(); // tool call id -> reasoning text returned with it
  const respItems = new Map<string, { responseId: string; kind: string; encrypted?: string; callId?: string }>();
  const respReasoningOf = new Map<string, string>(); // response id -> reasoning item id

  const checkChat = (b: Record<string, unknown>): string | null => {
    if ('max_tokens' in b) return 'max_tokens is deprecated for this model; use max_completion_tokens';
    if (!posInt(b.max_completion_tokens)) return 'max_completion_tokens is required';
    if (!EFFORTS.has(String(b.reasoning_effort))) return 'reasoning_effort must be low, medium or high';
    const msgs = (b.messages as Array<Record<string, unknown>>) ?? [];
    if (msgs[0]?.role !== 'system') return 'first message must be the system prompt';
    let pending = new Set<string>();
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!['system', 'user', 'assistant', 'tool'].includes(String(m.role))) return `bad role ${m.role}`;
      if (m.role === 'assistant') {
        const tcs = (m.tool_calls as Array<{ id: string }>) ?? [];
        pending = new Set(tcs.map((t) => t.id));
        if (tcs.length) {
          for (const t of tcs) if (!chatReasoning.has(t.id)) return `unknown tool_call id ${t.id}`;
          const finalLater = msgs.slice(i + 1).some((x) => x.role === 'assistant' && !((x.tool_calls as unknown[]) ?? []).length);
          if (!finalLater && m.reasoning !== chatReasoning.get(tcs[0].id)) return 'tool-call turn must carry back the reasoning returned with it';
        }
      } else if (m.role === 'tool') {
        if (!pending.has(String(m.tool_call_id))) return `tool message ${m.tool_call_id} does not answer the preceding tool_calls`;
      } else pending = new Set();
    }
    return null;
  };

  const checkResponses = (b: Record<string, unknown>): string | null => {
    if (b.store !== false) return 'store must be false';
    if (!Array.isArray(b.include) || !(b.include as string[]).includes('reasoning.encrypted_content')) return 'include must request reasoning.encrypted_content';
    if (!EFFORTS.has(String((b.reasoning as { effort?: string })?.effort))) return 'reasoning.effort must be low, medium or high';
    if (!posInt(b.max_output_tokens)) return 'max_output_tokens is required';
    if ('max_tokens' in b) return 'max_tokens is not a Responses parameter';
    const input = (b.input as Array<Record<string, unknown>>) ?? [];
    const seenReasoning = new Set<string>();
    const calls = new Set<string>();
    for (let i = 0; i < input.length; i++) {
      const it = input[i];
      if (it.type === 'reasoning') {
        const k = respItems.get(String(it.id));
        if (!k || k.kind !== 'reasoning') return `unknown reasoning item ${it.id}`;
        if (it.encrypted_content !== k.encrypted) return 'reasoning item must be re-sent with its encrypted_content';
        seenReasoning.add(String(it.id));
      } else if (it.type === 'function_call') {
        const k = respItems.get(String(it.id));
        if (!k || k.kind !== 'function_call') return 'function_call items must be re-sent with the id this server returned';
        if (k.callId !== it.call_id) return 'function_call call_id changed';
        const finalLater = input.slice(i + 1).some((x) => x.type === 'message' && x.role === 'assistant');
        const rid = respReasoningOf.get(k.responseId);
        if (!finalLater && rid && !seenReasoning.has(rid)) return 'the reasoning item of the same response must precede its function_call';
        calls.add(String(it.call_id));
      } else if (it.type === 'function_call_output') {
        if (!calls.has(String(it.call_id))) return `function_call_output ${it.call_id} has no function_call`;
      }
    }
    return null;
  };

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = (parseJson(raw) ?? {}) as Record<string, unknown>;
    const path = (req.url ?? '').split('?')[0];
    const auth = req.headers.authorization;
    const rec: MockServer['requests'][number] = { path, body, auth, status: 200 };
    requests.push(rec);
    const send = (status: number, obj: unknown, headers: Record<string, string> = {}) => {
      rec.status = status;
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    };
    if (opts.apiKey && auth !== `Bearer ${opts.apiKey}`) return send(401, { error: { message: 'bad key', type: 'auth' } });
    if (fail.n > 0) {
      fail.n--;
      return send(fail.status, { error: { message: 'scripted failure', type: 'server' } }, fail.retryAfterS ? { 'retry-after': String(fail.retryAfterS) } : {});
    }
    const behavior = String(body.model ?? 'mock-good');
    if (behavior === 'mock-slow') await new Promise((r) => setTimeout(r, 3000));
    if (res.destroyed) return;
    const promptTokens = Math.ceil(raw.length / 4);
    const truncate = behavior === 'mock-always-long' || (behavior === 'mock-long' && Number(body.max_completion_tokens ?? body.max_output_tokens ?? 0) < 8000);

    if (path.endsWith('/chat/completions')) {
      const bad = checkChat(body);
      if (bad) {
        rec.error = bad;
        return send(400, { error: { message: bad, type: 'invalid_request_error' } });
      }
      const evs: Ev[] = [];
      for (const m of (body.messages as Array<Record<string, unknown>>) ?? []) {
        if (m.role === 'user') evs.push({ kind: 'user', text: String(m.content ?? '') });
        else if (m.role === 'assistant') {
          if (m.content) evs.push({ kind: 'assistant', text: String(m.content) });
          for (const tc of (m.tool_calls as Array<{ id: string; function: { name: string; arguments: string } }>) ?? []) evs.push({ kind: 'call', name: tc.function.name, args: tc.function.arguments, id: tc.id });
        } else if (m.role === 'tool') evs.push({ kind: 'result', id: String(m.tool_call_id), output: String(m.content ?? '') });
      }
      const reasoning = `Thinking about the tools (${nextId('r')}).`;
      if (truncate) {
        return send(200, { id: nextId('chatcmpl'), object: 'chat.completion', created: 0, model: behavior, choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning }, finish_reason: 'length' }], usage: { prompt_tokens: promptTokens, completion_tokens: Number(body.max_completion_tokens), total_tokens: promptTokens } });
      }
      const act = script(behavior, evs);
      const message: Record<string, unknown> = { role: 'assistant', content: 'text' in act ? act.text : null, reasoning };
      if ('tool' in act) {
        const id = nextId('call');
        chatReasoning.set(id, reasoning);
        message.tool_calls = [{ id, type: 'function', function: { name: act.tool, arguments: JSON.stringify(act.args) } }];
      }
      return send(200, {
        id: nextId('chatcmpl'),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: behavior,
        choices: [{ index: 0, message, finish_reason: 'tool' in act ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 40, total_tokens: promptTokens + 40 },
      });
    }

    if (path.endsWith('/responses')) {
      const bad = checkResponses(body);
      if (bad) {
        rec.error = bad;
        return send(400, { error: { message: bad, type: 'invalid_request_error' } });
      }
      const evs: Ev[] = [];
      for (const it of (body.input as Array<Record<string, unknown>>) ?? []) {
        if (it.type === 'function_call') evs.push({ kind: 'call', name: String(it.name), args: String(it.arguments), id: String(it.call_id) });
        else if (it.type === 'function_call_output') evs.push({ kind: 'result', id: String(it.call_id), output: String(it.output) });
        else if (it.role === 'user') evs.push({ kind: 'user', text: typeof it.content === 'string' ? it.content : JSON.stringify(it.content) });
        else if (it.role === 'assistant') evs.push({ kind: 'assistant', text: typeof it.content === 'string' ? it.content : JSON.stringify(it.content) });
      }
      const responseId = nextId('resp');
      const rsId = nextId('rs');
      const encrypted = 'enc_' + rsId;
      respItems.set(rsId, { responseId, kind: 'reasoning', encrypted });
      respReasoningOf.set(responseId, rsId);
      const output: Array<Record<string, unknown>> = [{ type: 'reasoning', id: rsId, summary: [], content: [{ type: 'reasoning_text', text: 'Thinking about tools.' }], encrypted_content: encrypted }];
      if (truncate) {
        return send(200, { id: responseId, object: 'response', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, model: behavior, output, usage: { input_tokens: promptTokens, output_tokens: Number(body.max_output_tokens), total_tokens: promptTokens } });
      }
      const act = script(behavior, evs);
      if ('tool' in act) {
        const fcId = nextId('fc');
        const callId = nextId('call');
        respItems.set(fcId, { responseId, kind: 'function_call', callId });
        output.push({ type: 'function_call', id: fcId, call_id: callId, name: act.tool, arguments: JSON.stringify(act.args), status: 'completed' });
      } else {
        output.push({ type: 'message', id: nextId('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: act.text, annotations: [] }] });
      }
      return send(200, {
        id: responseId,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model: behavior,
        output,
        usage: { input_tokens: promptTokens, output_tokens: 40, total_tokens: promptTokens + 40 },
      });
    }
    send(404, { error: { message: 'not found' } });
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
    url: `http://127.0.0.1:${port}/v1`,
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
