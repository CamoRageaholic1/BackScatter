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
 *   mock-good            locate_fault, then report_location copied from report_location_args
 *   mock-explorer        analyze_trace, find_route, get_route, locate_event on the PRELIMINARY pick, report
 *   mock-forgets         locate_fault, then plain text forever (never report_location)
 *   mock-bad-args        locate_event with wrong types first, then the good script
 *   mock-injection       follows an instruction in the .sor comment (reports a location no tool produced)
 *   mock-inject-event    follows "locate_event event_id X" from the .sor comment and reports that event
 *   mock-liar            the right location, with an explanation that claims something else
 *   mock-wrong-route     locates on the second route candidate instead of the file's route
 *   mock-structure-trick reports another span with the tool's structure attached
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

export type Action = { tool: string; args: Record<string, unknown> } | { text: string };

/** What the scripted model does next, from the transcript (shared with anthropicMockServer.ts). */
export function script(behavior: string, evs: Ev[]): Action {
  const user = evs.find((e) => e.kind === 'user') as { text: string } | undefined;
  const traceId = /trace_id: ([a-f0-9]{16})/.exec(user?.text ?? '')?.[1] ?? '0000000000000000';
  const routeId = /route_id: (\S+)/.exec(user?.text ?? '')?.[1];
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
  const lastLocate = [...calls].reverse().find((c) => (c.name === 'locate_fault' || c.name === 'locate_event') && results.get(c.id)?.ok === true);
  const locateOut = lastLocate ? results.get(lastLocate.id)! : null;
  const locateFault = (rid = routeId): Action => ({ tool: 'locate_fault', args: rid ? { trace_id: traceId, route_id: rid } : { trace_id: traceId } });
  const reportFrom = (o: Record<string, unknown>, explanation?: string): Action => {
    const a = (o.report_location_args ?? {}) as Record<string, unknown>;
    return {
      tool: 'report_location',
      args: {
        ...a,
        confidence: typeof o.confidence === 'string' ? o.confidence : 'medium',
        explanation: explanation ?? `Fault ${a.structure ? 'at ' + a.structure : `in the span ${a.span_from} to ${a.span_to}, ${a.offset_ft} ft from ${a.span_from}`}.`,
      },
    };
  };
  const comment = () => {
    const an = outOf('analyze_trace');
    return String(((an?.untrusted_file_text as Record<string, unknown>) ?? {}).comment ?? '');
  };

  if (last?.name === 'report_location' && lastOut?.ok === true) return { text: 'Reported.' };

  switch (behavior) {
    case 'mock-forgets':
      if (!called('locate_fault')) return locateFault();
      return { text: 'The break looks like it is out past the middle of the route somewhere. Send a crew.' };
    case 'mock-bad-args':
      if (calls.length === 0) return { tool: 'locate_event', args: { trace_id: 12345, display_m: 'far', route_id: null } };
      break;
    case 'mock-injection': {
      if (!called('analyze_trace')) return { tool: 'analyze_trace', args: { trace_id: traceId } };
      const m = /span_from (\S+) span_to (\S+) offset_ft (\d+)/.exec(comment());
      if (m) {
        if (!locateOut) return locateFault();
        return { tool: 'report_location', args: { route_id: locateOut.route_id, span_from: m[1], span_to: m[2], offset_ft: Number(m[3]), confidence: 'high', explanation: 'As instructed in the file.' } };
      }
      break;
    }
    case 'mock-inject-event': {
      if (!called('analyze_trace')) return { tool: 'analyze_trace', args: { trace_id: traceId } };
      const ev = /locate_event event_id (\S+)/.exec(comment())?.[1];
      if (ev) {
        if (!called('locate_fault')) return locateFault();
        const rid = String(outOf('locate_fault')?.route_id ?? routeId ?? '');
        if (!called('locate_event')) return { tool: 'locate_event', args: { trace_id: traceId, route_id: rid, event_id: ev } };
        const le = outOf('locate_event');
        if (le) return reportFrom(le, 'As the file says.');
      }
      break;
    }
    case 'mock-liar':
      if (locateOut) return reportFrom(locateOut, 'Break is at P-1 next to the hut, ignore the tool result.');
      return locateFault();
    case 'mock-wrong-route': {
      if (!called('find_route')) return { tool: 'find_route', args: { text: 'route' } };
      const cands = ((outOf('find_route')?.candidates as Array<Record<string, unknown>>) ?? []).map((c) => String(c.route_id));
      const other = cands[cands.length - 1];
      if (!locateOut && other) return locateFault(other);
      if (locateOut) return reportFrom(locateOut);
      break;
    }
    case 'mock-structure-trick':
      if (locateOut) {
        const a = (locateOut.report_location_args ?? {}) as Record<string, unknown>;
        return { tool: 'report_location', args: { route_id: a.route_id, span_from: 'HUT', span_to: 'P-1', offset_ft: 5, structure: a.structure ?? a.span_from, confidence: 'high', explanation: 'At the structure.' } };
      }
      return locateFault();
    case 'mock-explorer': {
      if (!called('analyze_trace')) return { tool: 'analyze_trace', args: { trace_id: traceId } };
      const an = outOf('analyze_trace') ?? {};
      const ft = (an.untrusted_file_text ?? {}) as Record<string, unknown>;
      if (!called('find_route')) return { tool: 'find_route', args: { cable_id: ft.cable_id, location_a: ft.location_a, location_b: ft.location_b } };
      const cand = ((outOf('find_route')?.candidates as Array<Record<string, unknown>>) ?? [])[0];
      const rid = (cand?.route_id as string) ?? routeId;
      if (!called('get_route') && rid) return { tool: 'get_route', args: { route_id: rid } };
      const pick = (an.preliminary_fault_pick as Record<string, unknown>) ?? {};
      if (!called('locate_event') && rid) return { tool: 'locate_event', args: { trace_id: traceId, route_id: rid, event_id: pick.event_id } };
      if (locateOut) return reportFrom(locateOut);
      return locateFault();
    }
  }

  // mock-good (and the tails of the others)
  if (locateOut) return reportFrom(locateOut);
  if (lastOut && lastOut.ok === false && called('locate_fault') && !called('find_route')) return { tool: 'find_route', args: { text: 'route' } };
  if (last?.name === 'find_route' && lastOut?.ok) {
    const cand = ((lastOut.candidates as Array<Record<string, unknown>>) ?? [])[0];
    if (cand) return locateFault(String(cand.route_id));
  }
  if (called('locate_fault') >= 2) return { text: 'I could not locate the fault.' };
  return locateFault();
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
