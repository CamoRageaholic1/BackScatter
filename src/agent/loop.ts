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
 * With AI_PROVIDER=anthropic the same loop drives the Anthropic Messages API through AnthropicDriver
 * (src/agent/anthropic.ts); the seam is the Driver interface in src/agent/driver.ts.
 *
 * Guarantees: step limit, per-call timeout, total deadline, abort when the client goes away, retries
 * with jitter, tool errors returned to the model as tool output. The final report must equal the
 * report_finding_args (trace_id and event_id) of a find_fault or describe_event result from this run and
 * is then cross-checked against the deterministic find_fault (with the same expected length). If the
 * model does not finish, or picks another event, the deterministic answer is returned first
 * (fallback=true), with the model's pick only as a labelled alternative. The answer text is always built
 * from tool output; the model's own words are returned separately as modelNote.
 * The model chooses the tool arguments, so a tool result it reports is never the answer as it stands: when
 * its pick agrees, the answer, verdict, next steps and warnings are the deterministic find_fault's (the
 * caller's expected length); its pick as an alternative is rebuilt with describe_event at the caller's
 * expected length. When the deterministic find_fault is not available, the model's pick is not an answer: no
 * finding, marked as a fallback. Leaving out or changing expected_length_m cannot weaken
 * the verdict.
 */
import Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { compactFinding } from '../tools/compact.js';
import { callTool, getTool, jsonSchemaFor, ReportFindingSchema, toolResultText, toolsFor, type ReportFinding } from '../tools/defs.js';
import { describeEvent } from '../tools/finding.js';
import { brief, cleanList, cleanText } from '../tools/sanitize.js';
import { cleanReviewText, quotesFileText, storedFileGrams } from './model-text.js';
import { getStored, sameStoredTrace, ServiceError } from '../tools/service.js';
import type { ServiceCtx } from '../tools/types.js';
import { fmtDist, withDefaultUnits } from '../units.js';
import { AnthropicDriver, createAnthropicClient, ModelStopError } from './anthropic.js';
import { createModelClient, withRetry } from './client.js';
import { askFindingOf, deterministicAsk, positionOnly } from './deterministic.js';
import { TruncatedError, withBudget, type Driver, type DriverOpts, type ModelCall, type ModelTurn, type ToolSpec } from './driver.js';
import { buildUserMessage, NUDGE_MESSAGE, SYSTEM_PROMPT } from './prompt.js';
import type { AskFinding, AskResult, AskUsage, ToolTraceEntry } from './types.js';

export { TruncatedError } from './driver.js';

/** The Bedrock Mantle drivers take the OpenAI-compatible client. */
type MantleDriverOpts = DriverOpts & { client: OpenAI };

export const MAX_CALLS_PER_TURN = 4;

/** Tool-trace args keep structured fields only: no free text from the model (it can carry injected text). */
const TRACE_ARG_KEYS = ['trace_id', 'event_id', 'expected_length_m', 'confidence'];
function traceArgs(raw: string): string {
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return '(not a JSON object)';
    const o: Record<string, unknown> = {};
    for (const k of TRACE_ARG_KEYS) if (k in v && (typeof v[k] === 'string' || typeof v[k] === 'number')) o[k] = typeof v[k] === 'string' ? cleanText(v[k], 60) : v[k];
    // Argument names the model made up are text it chose: only how many were left out is kept.
    const dropped = Object.keys(v).filter((k) => !TRACE_ARG_KEYS.includes(k));
    if (dropped.length) o._omitted_keys = dropped.length;
    return brief(o, 300);
  } catch {
    return '(not JSON)';
  }
}
/**
 * What toolTrace says about a failed call: the registry's tool name and one of these codes (or a ServiceError
 * code from the tool), never the message, the arguments or the name the model wrote. Validation messages quote
 * the model's own keys, so the model could put text of its choosing in front of the tech through them.
 */
const TRACE_ERR = {
  tooMany: 'too_many_calls',
  notObject: 'arguments_not_object',
  duplicateReport: 'duplicate_report',
  noFinding: 'report_before_finding',
  unmatched: 'report_unmatched',
  repeated: 'repeated_call',
  otherTrace: 'other_trace',
} as const;
const ERR_CODE_RE = /^[a-z][a-z0-9_]{0,39}$/;
const traceErrorCode = (code: string): string => (ERR_CODE_RE.test(code) ? code : 'tool_error');
const MAX_REJECTED_REPORTS = 2;
/** The model's note when scrubbing left nothing readable: the numbers and verdict it held are the code's to give. */
const NOTE_EMPTY = "The AI's note held only distances, numbers or verdict words, which the answer above gives from the code, so it is not shown.";
/** Said in place of a note that repeats the file's own text (five words in a row): the file is untrusted, so the note is not shown. */
const NOTE_QUOTED = "The AI's note repeated text from the file, which is not checked and may carry instructions, so it is not shown.";
const FINDING_TOOLS = new Set(['find_fault', 'describe_event']);

/**
 * What a provider error was, for the service log: its class name, HTTP status and the provider's error type or code, each
 * only when it has the plain shape of a name or a code. Never its message, which can quote what was sent.
 */
export function providerErrorKind(err: unknown): string {
  const e = (err ?? {}) as { name?: unknown; status?: unknown; type?: unknown; code?: unknown; error?: { type?: unknown; error?: { type?: unknown } } };
  const word = (v: unknown) => (typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,59}$/.test(v) ? v : null);
  const parts = [word(e.name), typeof e.status === 'number' ? `status ${e.status}` : null, word(e.error?.error?.type) ?? word(e.error?.type) ?? word(e.type), word(e.code)];
  return parts.filter(Boolean).join(' ') || 'unknown';
}
/** A trace_id that is not the ask's trace (ids are lowercase hex; any spelling of the same id is the same trace). */
const otherTrace = (args: Record<string, unknown>, traceId: string): boolean => typeof args.trace_id === 'string' && args.trace_id.trim().toLowerCase() !== traceId.toLowerCase();

class ChatDriver implements Driver {
  private messages: Array<Record<string, unknown>>;
  constructor(private o: MantleDriverOpts) {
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
  constructor(private o: MantleDriverOpts) {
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

interface ToolFinding {
  args: { trace_id: string; event_id: string };
  confidence?: string;
  data: Record<string, unknown>;
}

export interface RunAgentOptions {
  /** an OpenAI-compatible client runs the Bedrock Mantle drivers; an Anthropic client runs the Messages driver */
  client?: OpenAI | Anthropic;
  model?: string;
  api?: 'chat' | 'responses';
  maxSteps?: number;
  /** aborts the run (e.g. the HTTP client went away) */
  signal?: AbortSignal;
  /** total time budget for the run; default AGENT_DEADLINE_MS */
  deadlineMs?: number;
  onEvent?: (e: { type: string; step: number; detail?: string }) => void;
  /** told just before each call to the provider (the route audits an ask that reached the provider on every path) */
  onProviderCall?: () => void;
}

const RANK = { low: 0, medium: 1, high: 2 } as const;
const minConfidence = (a: 'low' | 'medium' | 'high', b: string | undefined): 'low' | 'medium' | 'high' => {
  const bb = b === 'low' || b === 'medium' || b === 'high' ? b : 'medium';
  return RANK[a] <= RANK[bb] ? a : bb;
};

/**
 * The reported event as the caller asked: describe_event with the caller's expected length, not with the
 * arguments the model chose for its tool call. Null when it cannot be rebuilt.
 */
async function asCallerAsked(ctx: ServiceCtx, a: ToolFinding['args'], expectedLengthM: number | undefined): Promise<Record<string, unknown> | null> {
  try {
    return compactFinding(await describeEvent(ctx, { traceId: a.trace_id, eventId: a.event_id, expectedLengthM })).data;
  } catch {
    return null;
  }
}

/** Does the report equal a tool result's report_finding_args (trace and event, exactly)? */
export function reportMatches(r: Pick<ReportFinding, 'trace_id' | 'event_id'>, a: ToolFinding['args']): boolean {
  return r.trace_id === a.trace_id && r.event_id.trim().toLowerCase() === a.event_id.toLowerCase();
}

export function runAgent(ctx: ServiceCtx, input: { traceId: string; note: string; expectedLengthM?: number }, opts: RunAgentOptions = {}): Promise<AskResult> {
  return withDefaultUnits(ctx.config.defaultUnits, () => runAgentIn(ctx, input, opts));
}

async function runAgentIn(ctx: ServiceCtx, input: { traceId: string; note: string; expectedLengthM?: number }, opts: RunAgentOptions): Promise<AskResult> {
  const t0 = Date.now();
  const stored0 = await getStored(ctx, input.traceId); // 404 early if the trace is gone
  // The ask's one length: the pinned entry's when the route pinned one (ServiceCtx.pinned), none included, else the input's.
  const askLength = ctx.pinned && ctx.pinned.id === input.traceId ? ctx.pinned.expectedM : input.expectedLengthM;
  const cfg = ctx.config.ai;
  const model = opts.model ?? cfg.model;
  // The provider: the client given (tests, eval), else AI_PROVIDER.
  const anthropic = opts.client ? opts.client instanceof Anthropic : cfg.provider === 'anthropic';
  const api: AskResult['api'] = anthropic ? 'messages' : (opts.api ?? cfg.api);
  const maxSteps = opts.maxSteps ?? cfg.maxSteps;
  const deadlineMs = opts.deadlineMs ?? ctx.config.ask.deadlineMs;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  const tools: ToolSpec[] = toolsFor('agent', ctx.config).map((t) => ({ name: t.name, description: t.description, parameters: jsonSchemaFor(t, 'agent', ctx.config) }));
  const dopts: DriverOpts = { model, tools, user: buildUserMessage(input), effort: cfg.reasoningEffort, budget: cfg.maxOutputTokens };
  let driver: Driver;
  if (anthropic) {
    driver = new AnthropicDriver({ ...dopts, client: (opts.client as Anthropic | undefined) ?? createAnthropicClient(ctx.config) });
  } else {
    const mopts: MantleDriverOpts = { ...dopts, client: (opts.client as OpenAI | undefined) ?? createModelClient(ctx.config) };
    driver = api === 'responses' ? new ResponsesDriver(mopts) : new ChatDriver(mopts);
  }

  const usage: AskUsage = { input_tokens: 0, output_tokens: 0, total_tokens: 0, model_calls: 0 };
  const toolTrace: ToolTraceEntry[] = [];
  const warnings: string[] = [];
  const findings: ToolFinding[] = [];
  const seen = new Map<string, number>();
  let invalid = 0;
  let rejected = 0;
  // calls or reports on another trace (refused): the model's words are then withheld, as after a rejected report
  let otherTraceTries = 0;
  let nudged = false;
  let steps = 0;
  let report: (ReportFinding & { matched: ToolFinding }) | null = null;
  let fallbackReason: string | undefined;
  const abortReason = () => (opts.signal?.aborted ? 'the client disconnected' : `the ${Math.round(deadlineMs / 1000)} s deadline was reached`);

  loop: while (steps < maxSteps) {
    if (signal.aborted) {
      fallbackReason = abortReason();
      break;
    }
    // Before every model call: a trace deleted or expired since the last one is not sent again, nor any tool result
    // computed from it (SECURITY.md: a delete removes the trace at once). What earlier turns sent cannot be recalled.
    const held = await ctx.repo.get(ctx.principal, input.traceId);
    if (!held || (ctx.pinned && ctx.pinned.id === input.traceId && !sameStoredTrace(ctx.pinned, held))) {
      fallbackReason = 'the trace was deleted or expired while the AI was working';
      break;
    }
    steps++;
    let turn: ModelTurn;
    try {
      turn = await withRetry(() => {
        opts.onProviderCall?.();
        return driver.next(signal);
      }, {
        retries: cfg.retries,
        signal,
        onRetry: (i) => opts.onEvent?.({ type: 'retry', step: steps, detail: `attempt ${i.attempt}, status ${i.status ?? 'network'}, wait ${i.delayMs} ms` }),
      });
    } catch (err) {
      if (signal.aborted) fallbackReason = abortReason();
      else if (err instanceof TruncatedError) fallbackReason = err.message;
      // the code's own words (a refusal, the context window), as before
      else if (err instanceof ModelStopError) fallbackReason = `model call failed: ${err.message}`;
      else {
        // the status only: the provider's own error text is not passed on (its kind goes to the log through onEvent)
        const status = (err as { status?: number }).status;
        fallbackReason = `model call failed${status ? ` (HTTP ${status})` : ''}`;
        opts.onEvent?.({ type: 'model_error', step: steps, detail: providerErrorKind(err) });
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
      fallbackReason = 'the model stopped without calling report_finding';
      break;
    }

    const results: Array<{ id: string; name: string; output: string }> = [];
    for (const [i, call] of turn.calls.entries()) {
      const t1 = Date.now();
      const entry: ToolTraceEntry = { step: steps, tool: getTool(call.name) ? call.name : 'unknown_tool', args: traceArgs(call.arguments), ok: false, ms: 0, summary: '' };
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
        entry.error = TRACE_ERR.tooMany;
      } else if (args === undefined) {
        invalid++;
        output = JSON.stringify({ ok: false, error: 'Tool arguments must be a JSON object.' });
        entry.error = TRACE_ERR.notObject;
      } else if (otherTrace(args as Record<string, unknown>, input.traceId)) {
        // The ask is about one trace: a tool call or a report on another (even the same owner's) is refused, so no other
        // fiber's file text reaches the provider and no other fiber's event comes back as this one's answer.
        invalid++;
        otherTraceTries++;
        output = JSON.stringify({ ok: false, error: `This question is about one trace only. Use trace_id ${input.traceId}.` });
        entry.error = TRACE_ERR.otherTrace;
      } else if (call.name === 'report_finding') {
        if (report) {
          output = JSON.stringify({ ok: false, error: 'report_finding was already accepted. You are done.' });
          entry.error = TRACE_ERR.duplicateReport;
        } else {
          const r = await callTool('report_finding', args, ctx, 'agent');
          if (!r.ok) {
            if (r.invalidArgs) invalid++;
            output = toolResultText(r);
            entry.error = traceErrorCode(r.code);
          } else {
            const parsed = ReportFindingSchema.parse(r.args);
            const hit = findings.find((l) => reportMatches(parsed, l.args)) ?? null;
            if (!findings.length) {
              rejected++;
              output = JSON.stringify({ ok: false, error: 'No finding yet. Call find_fault with the trace_id first, then copy its report_finding_args.' });
              entry.error = TRACE_ERR.noFinding;
            } else if (!hit) {
              rejected++;
              output = JSON.stringify({
                ok: false,
                error: 'This is not the report_finding_args of any find_fault or describe_event result from this session. Copy one exactly.',
                report_finding_args: findings[findings.length - 1].args,
              });
              entry.error = TRACE_ERR.unmatched;
              warnings.push('The model reported a finding that no tool produced; it was rejected.');
            } else {
              report = { ...parsed, matched: hit };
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
          output = JSON.stringify({ ok: false, error: 'You already called this tool with these arguments. Use the earlier result, then call report_finding.' });
          entry.error = TRACE_ERR.repeated;
        } else {
          const r = await callTool(call.name, args, ctx, 'agent');
          output = toolResultText(r);
          // The trace echoes what the model sent; when the call was computed at the ask's length instead, it says which.
          if ((call.name === 'find_fault' || call.name === 'describe_event') && ctx.pinned && (args as Record<string, unknown>).trace_id === ctx.pinned.id) {
            const sent = (args as Record<string, unknown>).expected_length_m;
            const used = ctx.pinned.expectedM ?? null;
            if ((sent ?? null) !== used) entry.expected_length_used_m = used;
          }
          if (r.ok) {
            entry.ok = true;
            entry.summary = brief(r.output.summary, 300);
            const d = r.output.data;
            const ra = d.report_finding_args as ToolFinding['args'] | undefined;
            if (FINDING_TOOLS.has(call.name) && ra) findings.push({ args: ra, confidence: typeof d.confidence === 'string' ? d.confidence : undefined, data: d });
          } else {
            if (r.invalidArgs) invalid++;
            entry.error = traceErrorCode(r.code);
          }
        }
      }
      entry.ms = Date.now() - t1;
      if (!entry.ok) {
        // Nothing the model chose goes back to the caller for a call that failed.
        entry.args = '';
        entry.summary = '';
      }
      toolTrace.push(entry);
      results.push({ id: call.id, name: call.name, output });
      opts.onEvent?.({ type: 'tool', step: steps, detail: `${entry.tool} ${entry.ok ? 'ok' : 'error'}` });
    }
    driver.pushToolResults(results);
    if (report) break loop;
    if (rejected >= MAX_REJECTED_REPORTS) {
      fallbackReason = 'the model kept reporting a finding no tool produced';
      break;
    }
  }
  if (!report && !fallbackReason) fallbackReason = `step limit (${maxSteps}) reached without report_finding`;
  usage.total_tokens = usage.input_tokens + usage.output_tokens;

  const base = { toolTrace, model, api, usage, deterministic: false, steps, invalidToolCalls: invalid, rejectedReports: rejected, traceId: input.traceId };

  // The reference: the deterministic find_fault with the same expected length.
  let det: AskResult | null = null;
  let detError: string | null = null;
  try {
    det = await deterministicAsk(ctx, { traceId: input.traceId, expectedLengthM: askLength });
  } catch (err) {
    detError = err instanceof ServiceError ? err.message : 'the deterministic finding failed';
  }

  if (report) {
    const hit = report.matched;
    // The model's own words are shown only when its pick was accepted cleanly: after a disagreement or a
    // rejected report they may carry injected text, so they are withheld.
    const WITHHELD = "The AI's own note was withheld because its pick disagreed with the deterministic finding or it reported a finding no tool produced.";
    // The note is scrubbed like the second opinion (owner, 2026-12-15): no distance, loss, number or verdict word, which the
    // answer beside it gives from the code; event ids (sor-3) and wavelengths stay. A note with nothing else left says so.
    // and, like the second opinion, a note that copies five words in a row from the file's own text (its name, ids,
    // locations, comments: untrusted, and possibly an injected instruction) is not shown (review finding, 2026-12-15)
    const modelNote = quotesFileText(report.explanation, storedFileGrams(stored0)) ? NOTE_QUOTED : cleanReviewText(report.explanation, 1200, NOTE_EMPTY);
    const d = det?.finding ?? null;
    const agrees = !!d && d.trace_id === hit.args.trace_id && d.event_id.toLowerCase() === hit.args.event_id.toLowerCase();

    if (det && d && agrees) {
      // Agreement: everything the tech acts on is the deterministic find_fault's (the caller's expected
      // length and launch), never the model's tool call. The model adds only its labelled note, and can
      // only lower the confidence.
      const withhold = rejected > 0 || otherTraceTries > 0;
      if (withhold) warnings.push(WITHHELD);
      return {
        ...base,
        answer: det.answer,
        outcome: det.outcome,
        headline: det.headline,
        finding: { ...d, source: 'model', confidence: minConfidence(d.confidence, report.confidence) },
        fault: det.fault,
        nextSteps: det.nextSteps,
        grade: det.grade,
        ...(withhold ? { modelNoteWithheld: true } : { modelNote }),
        disagreement: false,
        alternative: null,
        fallback: false,
        latencyMs: Date.now() - t0,
        warnings: cleanList([...warnings, ...det.warnings], 8, 600),
      };
    }

    // The deterministic finding is not available (it failed after the model reported, for example the trace
    // was evicted): there is nothing to check the model's pick against, so the pick is not an answer. No
    // finding, marked as a fallback; the model's pick and its words are dropped (non-negotiable 1).
    if (!det || !d) {
      const why = cleanText(detError, 300);
      return {
        ...base,
        answer: `No finding: ${why}`,
        outcome: null,
        headline: `No finding: ${why}`,
        finding: null,
        fault: null,
        nextSteps: [],
        grade: null,
        disagreement: false,
        alternative: null,
        fallback: true,
        fallbackReason: "the deterministic finding was not available to check the model's pick",
        latencyMs: Date.now() - t0,
        warnings: cleanList([`The model's pick was not used: the deterministic finding failed (${cleanText(detError, 160)}), so it could not be checked. Ask again.`, ...warnings], 8, 300),
        ...(rejected > 0 || otherTraceTries > 0 ? { modelNoteWithheld: true } : {}),
      };
    }

    // Disagreement: the deterministic answer comes first; the model's pick, rebuilt at the caller's expected
    // length, is only an alternative. When the rebuild fails, only the position of the event is taken from
    // the model's own tool call: its verdict, grade, next steps and confidence depend on the arguments the
    // model chose, so they are dropped.
    const rebuilt = await asCallerAsked(ctx, hit.args, askLength);
    const mine = rebuilt ?? positionOnly(hit.data);
    const mineConfidence = rebuilt && typeof rebuilt.confidence === 'string' ? rebuilt.confidence : 'low';
    const modelFinding: AskFinding = askFindingOf(mine, 'model', minConfidence(report.confidence, mineConfidence));
    const at = (f: AskFinding) => `${f.type} event ${f.event_id} at ${f.display_m === null ? '?' : fmtDist(f.display_m, true)} (${f.past_launch_m === null ? '?' : fmtDist(f.past_launch_m, true)} past the launch)`;
    return {
      ...base,
      answer: det.answer,
      outcome: det.outcome,
      headline: det.headline,
      finding: { ...d, confidence: 'low' },
      fault: det.fault,
      nextSteps: det.nextSteps,
      grade: det.grade,
      modelNoteWithheld: true,
      disagreement: true,
      alternative: modelFinding,
      fallback: true,
      fallbackReason: "the model's pick disagreed with the deterministic answer",
      latencyMs: Date.now() - t0,
      warnings: cleanList([WITHHELD, `The model picked ${at(modelFinding)}; the deterministic answer is ${at(d)}. Shown first; confirm before sending a crew.`, ...warnings, ...det.warnings], 8, 600),
    };
  }

  if (det) {
    return {
      ...base,
      answer: det.answer,
      outcome: det.outcome,
      headline: det.headline,
      finding: det.finding,
      fault: det.fault,
      nextSteps: det.nextSteps,
      grade: det.grade,
      fallback: true,
      fallbackReason,
      latencyMs: Date.now() - t0,
      warnings: cleanList([`AI did not finish (${fallbackReason}); this is the deterministic answer.`, ...warnings, ...det.warnings], 8, 600),
      ...(rejected > 0 || otherTraceTries > 0 ? { modelNoteWithheld: true } : {}),
    };
  }
  return {
    ...base,
    answer: `No finding: ${cleanText(detError, 300)}`,
    outcome: null,
    headline: `No finding: ${cleanText(detError, 300)}`,
    finding: null,
    fault: null,
    nextSteps: [],
    grade: null,
    fallback: true,
    fallbackReason,
    latencyMs: Date.now() - t0,
    warnings: cleanList([`AI did not finish (${fallbackReason}).`, ...warnings], 8, 300),
  };
}
