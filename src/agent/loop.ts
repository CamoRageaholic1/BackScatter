/**
 * The tool loop against Bedrock Mantle (OpenAI compatible), for gpt-oss class models:
 *  - Chat Completions: tools + tool_calls + role "tool" messages, stateless, full history each call.
 *    The raw chain of thought comes back as `reasoning` (or `reasoning_content`) on the assistant
 *    message; it is passed back on tool-call turns and dropped after a final message (gpt-oss guidance).
 *  - Responses: function tools, function_call / function_call_output items, store:false with
 *    include:["reasoning.encrypted_content"]; output items (reasoning included) are re-sent as returned
 *    each turn and reasoning is dropped after a final message.
 * Output budget: max_completion_tokens / max_output_tokens (it includes reasoning), reasoning effort
 * configurable (default low); a truncated turn is retried once with twice the budget.
 *
 * Guarantees: step limit, per-call timeout, total deadline, abort when the client goes away, retries
 * with jitter, tool errors returned to the model as tool output. The final report must equal the
 * report_location_args of a locate result from this run (offset within 5 ft) and is then cross-checked
 * against the deterministic locate_fault on the tech's route (or the auto-matched one). If the model
 * does not finish, or disagrees, the deterministic answer is returned first (fallback=true), with the
 * model's pick only as a labelled alternative. The answer text is always built from tool output; the
 * model's own words are returned separately as modelNote.
 */
import type OpenAI from 'openai';
import type { PlantRoute } from '../contract.js';
import { callTool, jsonSchemaFor, ReportLocationSchema, toolResultText, toolsFor, type ReportLocation } from '../tools/defs.js';
import { brief, cleanList, cleanText, round } from '../tools/sanitize.js';
import { getRoute, getStored, groundOfReport, ServiceError } from '../tools/service.js';
import type { ServiceCtx } from '../tools/types.js';
import { createModelClient, withRetry } from './client.js';
import { deterministicAsk, templateFromCompact } from './deterministic.js';
import { buildUserMessage, NUDGE_MESSAGE, SYSTEM_PROMPT } from './prompt.js';
import type { AskLocation, AskResult, AskUsage, ToolTraceEntry } from './types.js';

interface ModelCall {
  id: string;
  name: string;
  arguments: string;
}
interface ModelTurn {
  calls: ModelCall[];
  text: string;
  inputTokens: number;
  outputTokens: number;
}
interface Driver {
  next(signal: AbortSignal): Promise<ModelTurn>;
  pushToolResults(results: Array<{ id: string; name: string; output: string }>): void;
  pushUser(text: string): void;
}

interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export class TruncatedError extends Error {
  constructor(readonly budget: number) {
    super(`model output was truncated at ${budget} tokens (reasoning plus answer)`);
    this.name = 'TruncatedError';
  }
}

interface DriverOpts {
  client: OpenAI;
  model: string;
  tools: ToolSpec[];
  user: string;
  effort: 'low' | 'medium' | 'high';
  budget: number;
}

const MAX_CALLS_PER_TURN = 4;

/** Tool-trace args keep structured fields only: no free text from the model (it can carry injected text). */
const TRACE_ARG_KEYS = ['trace_id', 'route_id', 'event_id', 'span_from', 'span_to', 'offset_ft', 'structure', 'direction', 'launch_m', 'helix_factor_pct', 'calibrate', 'confidence'];
function traceArgs(raw: string): string {
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return '(not a JSON object)';
    const o: Record<string, unknown> = {};
    for (const k of TRACE_ARG_KEYS) if (k in v && (typeof v[k] === 'string' || typeof v[k] === 'number')) o[k] = typeof v[k] === 'string' ? cleanText(v[k], 60) : v[k];
    const dropped = Object.keys(v).filter((k) => !TRACE_ARG_KEYS.includes(k));
    if (dropped.length) o._omitted = dropped.slice(0, 8).map((k) => cleanText(k, 20));
    return brief(o, 300);
  } catch {
    return '(not JSON)';
  }
}
const MATCH_TOL_FT = 50;
const REPORT_OFFSET_TOL_FT = 5;
const MAX_REJECTED_REPORTS = 2;

/** One model turn with a single truncation retry at twice the budget. */
async function withBudget<T extends { truncated: boolean }>(budget: number, call: (b: number) => Promise<T>): Promise<T> {
  const first = await call(budget);
  if (!first.truncated) return first;
  const bigger = Math.min(65536, budget * 2);
  const second = await call(bigger);
  if (second.truncated) throw new TruncatedError(bigger);
  return second;
}

class ChatDriver implements Driver {
  private messages: Array<Record<string, unknown>>;
  constructor(private o: DriverOpts) {
    this.messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: o.user },
    ];
  }
  async next(signal: AbortSignal): Promise<ModelTurn> {
    const tools = this.o.tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
    const r = await withBudget(this.o.budget, async (budget) => {
      const resp = await this.o.client.chat.completions.create(
        { model: this.o.model, messages: this.messages as never, tools, tool_choice: 'auto', max_completion_tokens: budget, reasoning_effort: this.o.effort } as never,
        { signal },
      );
      const choice = (resp as unknown as { choices?: Array<{ finish_reason?: string; message?: Record<string, unknown> }> }).choices?.[0];
      return { resp: resp as unknown as { usage?: { prompt_tokens?: number; completion_tokens?: number } }, choice, truncated: choice?.finish_reason === 'length' };
    });
    const msg = (r.choice?.message ?? { role: 'assistant', content: '' }) as {
      content?: string | null;
      reasoning?: unknown;
      reasoning_content?: unknown;
      tool_calls?: Array<{ id: string; type: string; function?: { name: string; arguments: string } }>;
    };
    const calls: ModelCall[] = (msg.tool_calls ?? [])
      .filter((tc) => tc && tc.type === 'function' && tc.function)
      .map((tc, i) => ({ id: tc.id || `call_${Date.now()}_${i}`, name: tc.function!.name, arguments: tc.function!.arguments ?? '{}' }));
    const assistant: Record<string, unknown> = { role: 'assistant', content: msg.content ?? '' };
    if (calls.length) {
      assistant.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }));
      // Tool-call turn: keep the chain of thought for the next turn, in the field it came in.
      if (typeof msg.reasoning === 'string') assistant.reasoning = msg.reasoning;
      else if (typeof msg.reasoning_content === 'string') assistant.reasoning_content = msg.reasoning_content;
    } else {
      // Final message: earlier reasoning is no longer passed back.
      for (const m of this.messages) {
        delete m.reasoning;
        delete m.reasoning_content;
      }
    }
    this.messages.push(assistant);
    return { calls, text: msg.content ?? '', inputTokens: r.resp.usage?.prompt_tokens ?? 0, outputTokens: r.resp.usage?.completion_tokens ?? 0 };
  }
  pushToolResults(results: Array<{ id: string; name: string; output: string }>): void {
    for (const r of results) this.messages.push({ role: 'tool', tool_call_id: r.id, content: r.output });
  }
  pushUser(text: string): void {
    this.messages.push({ role: 'user', content: text });
  }
}

class ResponsesDriver implements Driver {
  private transcript: Array<Record<string, unknown>>;
  constructor(private o: DriverOpts) {
    this.transcript = [{ role: 'user', content: o.user }];
  }
  async next(signal: AbortSignal): Promise<ModelTurn> {
    const tools = this.o.tools.map((t) => ({ type: 'function' as const, name: t.name, description: t.description, parameters: t.parameters, strict: false }));
    const r = await withBudget(this.o.budget, async (budget) => {
      const resp = (await this.o.client.responses.create(
        {
          model: this.o.model,
          instructions: SYSTEM_PROMPT,
          input: this.transcript,
          tools,
          tool_choice: 'auto',
          store: false,
          include: ['reasoning.encrypted_content'],
          reasoning: { effort: this.o.effort },
          max_output_tokens: budget,
        } as never,
        { signal },
      )) as unknown as {
        status?: string;
        incomplete_details?: { reason?: string } | null;
        output?: Array<Record<string, unknown>>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      return { resp, truncated: resp.status === 'incomplete' && (resp.incomplete_details?.reason ?? 'max_output_tokens') === 'max_output_tokens' };
    });
    const calls: ModelCall[] = [];
    let text = '';
    const items: Array<Record<string, unknown>> = [];
    for (const item of r.resp.output ?? []) {
      if (item.type === 'function_call') {
        const callId = String(item.call_id ?? item.id ?? `call_${Date.now()}_${calls.length}`);
        calls.push({ id: callId, name: String(item.name ?? ''), arguments: typeof item.arguments === 'string' ? item.arguments : '{}' });
        items.push({ ...item, call_id: callId });
      } else if (item.type === 'message') {
        const parts = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : [];
        text += parts.map((p) => (typeof p.text === 'string' ? p.text : '')).join('');
        items.push({ ...item });
      } else if (item.type === 'reasoning') {
        items.push({ ...item }); // re-sent as returned: id, summary, content, encrypted_content
      }
    }
    if (!calls.length) {
      // Final message: drop earlier reasoning items (gpt-oss guidance), keep this turn's message.
      this.transcript = this.transcript.filter((i) => i.type !== 'reasoning');
      this.transcript.push(...items.filter((i) => i.type !== 'reasoning'));
    } else {
      this.transcript.push(...items);
    }
    return { calls, text, inputTokens: r.resp.usage?.input_tokens ?? 0, outputTokens: r.resp.usage?.output_tokens ?? 0 };
  }
  pushToolResults(results: Array<{ id: string; name: string; output: string }>): void {
    for (const r of results) this.transcript.push({ type: 'function_call_output', call_id: r.id, output: r.output });
  }
  pushUser(text: string): void {
    this.transcript.push({ role: 'user', content: text });
  }
}

interface ToolLocation {
  route_id: string;
  args: { route_id: string; span_from: string; span_to: string; offset_ft: number; structure?: string };
  ground: number | null;
  confidence?: string;
  data: Record<string, unknown>;
}

export interface RunAgentOptions {
  client?: OpenAI;
  model?: string;
  api?: 'chat' | 'responses';
  maxSteps?: number;
  /** aborts the run (e.g. the HTTP client went away) */
  signal?: AbortSignal;
  /** total time budget for the run; default AGENT_DEADLINE_MS */
  deadlineMs?: number;
  onEvent?: (e: { type: string; step: number; detail?: string }) => void;
}

const RANK = { low: 0, medium: 1, high: 2 } as const;
const minConfidence = (a: 'low' | 'medium' | 'high', b: string | undefined): 'low' | 'medium' | 'high' => {
  const bb = b === 'low' || b === 'medium' || b === 'high' ? b : 'medium';
  return RANK[a] <= RANK[bb] ? a : bb;
};

/** Does the report equal a tool result's report_location_args (route, span, structure), offset within 5 ft? */
export function reportMatches(r: ReportLocation, a: ToolLocation['args']): boolean {
  if (r.route_id !== a.route_id || r.span_from !== a.span_from || r.span_to !== a.span_to) return false;
  const rs = r.structure ?? null;
  const as = a.structure ?? null;
  const structureOk = rs === as || (rs === null && as !== null && a.span_from === as && a.span_to === as);
  return structureOk && Math.abs(r.offset_ft - (a.offset_ft ?? 0)) <= REPORT_OFFSET_TOL_FT;
}

export async function runAgent(ctx: ServiceCtx, input: { traceId: string; note: string; routeId?: string }, opts: RunAgentOptions = {}): Promise<AskResult> {
  const t0 = Date.now();
  getStored(ctx, input.traceId); // 404 early if the trace is gone
  const cfg = ctx.config.ai;
  const model = opts.model ?? cfg.model;
  const api = opts.api ?? cfg.api;
  const maxSteps = opts.maxSteps ?? cfg.maxSteps;
  const deadlineMs = opts.deadlineMs ?? ctx.config.ask.deadlineMs;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  const client = opts.client ?? createModelClient(ctx.config);
  const tools: ToolSpec[] = toolsFor('agent', ctx.config).map((t) => ({ name: t.name, description: t.description, parameters: jsonSchemaFor(t, 'agent', ctx.config) }));
  const dopts: DriverOpts = { client, model, tools, user: buildUserMessage(input), effort: cfg.reasoningEffort, budget: cfg.maxOutputTokens };
  const driver: Driver = api === 'responses' ? new ResponsesDriver(dopts) : new ChatDriver(dopts);

  const usage: AskUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, model_calls: 0 };
  const toolTrace: ToolTraceEntry[] = [];
  const warnings: string[] = [];
  const locations: ToolLocation[] = [];
  const routes = new Map<string, PlantRoute>();
  const seen = new Map<string, number>();
  let invalid = 0;
  let rejected = 0;
  let nudged = false;
  let steps = 0;
  let report: (ReportLocation & { ground: number | null; matched: ToolLocation }) | null = null;
  let fallbackReason: string | undefined;

  const routeOf = async (id: string): Promise<PlantRoute | null> => {
    if (routes.has(id)) return routes.get(id)!;
    try {
      const r = await getRoute(ctx, id);
      routes.set(id, r);
      return r;
    } catch {
      return null;
    }
  };
  const abortReason = () => (opts.signal?.aborted ? 'the client disconnected' : `the ${Math.round(deadlineMs / 1000)} s deadline was reached`);

  loop: while (steps < maxSteps) {
    if (signal.aborted) {
      fallbackReason = abortReason();
      break;
    }
    steps++;
    let turn: ModelTurn;
    try {
      turn = await withRetry(() => driver.next(signal), {
        retries: cfg.retries,
        signal,
        onRetry: (i) => opts.onEvent?.({ type: 'retry', step: steps, detail: `attempt ${i.attempt}, status ${i.status ?? 'network'}, wait ${i.delayMs} ms` }),
      });
    } catch (err) {
      if (signal.aborted) fallbackReason = abortReason();
      else if (err instanceof TruncatedError) fallbackReason = err.message;
      else {
        const status = (err as { status?: number }).status;
        fallbackReason = `model call failed${status ? ` (HTTP ${status})` : ''}: ${cleanText((err as Error).message, 160)}`;
      }
      break;
    }
    usage.model_calls++;
    usage.input_tokens += turn.inputTokens;
    usage.output_tokens += turn.outputTokens;

    if (!turn.calls.length) {
      if (!nudged && steps < maxSteps) {
        nudged = true;
        driver.pushUser(NUDGE_MESSAGE);
        continue;
      }
      fallbackReason = 'the model stopped without calling report_location';
      break;
    }

    const results: Array<{ id: string; name: string; output: string }> = [];
    for (const [i, call] of turn.calls.entries()) {
      const t1 = Date.now();
      const entry: ToolTraceEntry = { step: steps, tool: cleanText(call.name, 40), args: traceArgs(call.arguments), ok: false, ms: 0, summary: '' };
      let output: string;
      let args: unknown;
      try {
        args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
        if (!args || typeof args !== 'object' || Array.isArray(args)) args = undefined;
      } catch {
        args = undefined;
      }
      if (i >= MAX_CALLS_PER_TURN) {
        output = JSON.stringify({ ok: false, error: 'Too many tool calls in one turn. Call one tool at a time.' });
        entry.error = 'too many calls in one turn';
      } else if (args === undefined) {
        invalid++;
        output = JSON.stringify({ ok: false, error: 'Tool arguments must be a JSON object.' });
        entry.error = 'arguments were not a JSON object';
      } else if (call.name === 'report_location') {
        if (report) {
          output = JSON.stringify({ ok: false, error: 'report_location was already accepted. You are done.' });
          entry.error = 'duplicate report';
        } else {
          const r = await callTool('report_location', args, ctx, 'agent');
          if (!r.ok) {
            if (r.invalidArgs) invalid++;
            output = toolResultText(r);
            entry.error = r.error;
          } else {
            const parsed = ReportLocationSchema.parse(r.args);
            const loc = locations.find((l) => reportMatches(parsed, l.args)) ?? null;
            if (!locations.length) {
              rejected++;
              output = JSON.stringify({ ok: false, error: 'No locate result yet. Call locate_fault with the trace_id first, then copy its report_location_args.' });
              entry.error = 'report before any locate result';
            } else if (!loc) {
              rejected++;
              output = JSON.stringify({
                ok: false,
                error: 'This is not the report_location_args of any locate_fault or locate_event result from this session. Copy one exactly.',
                report_location_args: locations[locations.length - 1].args,
              });
              entry.error = 'report did not match any tool result';
              warnings.push('The model reported a location that no tool produced; it was rejected.');
            } else {
              const route = await routeOf(loc.route_id);
              report = { ...parsed, ground: route ? groundOfReport(route, loc.args) : null, matched: loc };
              output = toolResultText(r);
              entry.ok = true;
              entry.summary = brief(r.output.summary, 300);
            }
          }
        }
      } else {
        const key = call.name + ':' + JSON.stringify(args);
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        if (n > 2) {
          output = JSON.stringify({ ok: false, error: 'You already called this tool with these arguments. Use the earlier result, then call report_location.' });
          entry.error = 'repeated call';
        } else {
          const r = await callTool(call.name, args, ctx, 'agent');
          output = toolResultText(r);
          if (r.ok) {
            entry.ok = true;
            entry.summary = brief(r.output.summary, 300);
            const d = r.output.data;
            const ra = d.report_location_args as ToolLocation['args'] | undefined;
            if ((call.name === 'locate_fault' || call.name === 'locate_event') && ra) {
              const route = await routeOf(ra.route_id);
              locations.push({ route_id: ra.route_id, args: ra, ground: route ? groundOfReport(route, ra) : null, confidence: typeof d.confidence === 'string' ? d.confidence : undefined, data: d });
            }
          } else {
            if (r.invalidArgs) invalid++;
            entry.error = r.error;
          }
        }
      }
      entry.ms = Date.now() - t1;
      toolTrace.push(entry);
      results.push({ id: call.id, name: call.name, output });
      opts.onEvent?.({ type: 'tool', step: steps, detail: `${entry.tool} ${entry.ok ? 'ok' : 'error'}` });
    }
    driver.pushToolResults(results);
    if (report) break loop;
    if (rejected >= MAX_REJECTED_REPORTS) {
      fallbackReason = 'the model kept reporting a location no tool produced';
      break;
    }
  }
  if (!report && !fallbackReason) fallbackReason = `step limit (${maxSteps}) reached without report_location`;
  usage.total_tokens = usage.input_tokens + usage.output_tokens;

  const base = { toolTrace, model, api, usage, deterministic: false, steps, invalidToolCalls: invalid, rejectedReports: rejected, traceId: input.traceId };

  // The reference: deterministic locate_fault on the tech's route, or the one the file matches.
  let det: AskResult | null = null;
  let detError: string | null = null;
  try {
    det = await deterministicAsk(ctx, { traceId: input.traceId, routeId: input.routeId });
  } catch (err) {
    detError = err instanceof ServiceError ? err.message : 'the deterministic locate failed';
  }

  if (report) {
    const loc = report.matched;
    // The model's own words are shown only when its pick was accepted cleanly: after a disagreement or a
    // rejected report they may carry injected dispatch text, so they are withheld.
    const WITHHELD = "The AI's own note was withheld because its pick disagreed with the locator or it reported a location no tool produced.";
    const modelNote = cleanText(report.explanation, 1200);
    const modelLoc: AskLocation = {
      route_id: loc.args.route_id,
      span_from: loc.args.span_from,
      span_to: loc.args.span_to,
      offset_ft: loc.args.offset_ft,
      ...(loc.args.structure ? { structure: loc.args.structure } : {}),
      ground_ft: round(report.ground, 0),
      confidence: minConfidence(report.confidence, loc.confidence),
      explanation: templateFromCompact(loc.data),
      source: 'model',
    };
    const d = det?.location ?? null;
    const agrees =
      !!d &&
      d.route_id === modelLoc.route_id &&
      ((!!d.structure && d.structure === modelLoc.structure) || (d.ground_ft !== null && modelLoc.ground_ft !== null && Math.abs(d.ground_ft - modelLoc.ground_ft) <= MATCH_TOL_FT));

    if (det && d && !agrees) {
      // Disagreement: the deterministic answer comes first; the model's pick is only an alternative.
      return {
        ...base,
        answer: det.answer,
        location: { ...d, confidence: 'low' },
        locate: det.locate,
        modelNoteWithheld: true,
        disagreement: true,
        alternative: modelLoc,
        fallback: true,
        fallbackReason: "the model's pick disagreed with the deterministic answer",
        latencyMs: Date.now() - t0,
        warnings: cleanList(
          [
            WITHHELD,
            `The model picked ${modelLoc.structure && modelLoc.span_from === modelLoc.span_to ? modelLoc.structure : `${modelLoc.span_from} to ${modelLoc.span_to} +${modelLoc.offset_ft} ft`} on ${modelLoc.route_id}; the deterministic answer is ${d.structure && d.span_from === d.span_to ? d.structure : `${d.span_from} to ${d.span_to} +${d.offset_ft} ft`} on ${d.route_id}. Shown first; confirm before dispatching.`,
            ...warnings,
            ...det.warnings,
          ],
          8,
          300,
        ),
        routeId: d.route_id,
      };
    }
    if (!det) warnings.push(`Could not cross-check against the deterministic answer (${cleanText(detError, 160)}); the route came from the model's search. Confirm the route.`);
    const answer = templateFromCompact(loc.data);
    const withhold = rejected > 0;
    if (withhold) warnings.push(WITHHELD);
    return {
      ...base,
      answer,
      location: { ...modelLoc, explanation: answer, confidence: det ? modelLoc.confidence : 'low' },
      locate: { ...((loc.data.answer ?? {}) as Record<string, unknown>), route_id: loc.route_id, report_location_args: loc.args },
      ...(withhold ? { modelNoteWithheld: true } : { modelNote }),
      disagreement: false,
      alternative: null,
      fallback: false,
      latencyMs: Date.now() - t0,
      warnings: cleanList([...warnings, ...((loc.data.warnings as string[] | undefined) ?? [])], 8, 300),
      routeId: loc.route_id,
    };
  }

  if (det) {
    return {
      ...base,
      answer: det.answer,
      location: det.location,
      locate: det.locate,
      fallback: true,
      fallbackReason,
      latencyMs: Date.now() - t0,
      warnings: cleanList([`AI did not finish (${fallbackReason}); this is the deterministic answer.`, ...warnings, ...det.warnings], 8, 300),
      ...(rejected > 0 ? { modelNoteWithheld: true } : {}),
      routeId: det.routeId,
    };
  }
  return {
    ...base,
    answer: `No location: ${cleanText(detError, 300)}`,
    location: null,
    locate: null,
    fallback: true,
    fallbackReason,
    latencyMs: Date.now() - t0,
    warnings: cleanList([`AI did not finish (${fallbackReason}).`, ...warnings], 8, 300),
    routeId: input.routeId ?? null,
  };
}
