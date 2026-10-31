/**
 * Deterministic /v1/ask: find_fault plus a templated plain-language answer. Used when AI_PROVIDER=off
 * and as the fallback (and the cross-check) when a model does not finish with a valid report_finding.
 */
import { compactFinding, findingNumbers } from '../tools/compact.js';
import { findFault, type FaultFinding } from '../tools/finding.js';
import { brief, cleanList, cleanText, round } from '../tools/sanitize.js';
import type { ServiceCtx } from '../tools/types.js';
import { fmtDist, withDefaultUnits } from '../units.js';
import type { AskFinding, AskGrade, AskResult } from './types.js';

const fmt = (v: unknown, d = 1) => {
  const r = typeof v === 'number' ? round(v, d) : null;
  return r === null ? '?' : r.toLocaleString('en-US', { maximumFractionDigits: d });
};

/** A distance from a compact tool output (meters) as text in the current unit; '?' when it is missing. */
const dist = (v: unknown, miles = false) => (typeof v === 'number' && Number.isFinite(v) ? fmtDist(v, miles) : '?');

const WHAT: Record<string, string> = {
  end: 'the end of the light (a break, or the far end of the fiber)',
  reflective: 'a reflective event (a connector or mechanical splice)',
  nonreflective: 'a loss (a splice or a bend)',
  launch: 'the connector at the launch end (the FDP port)',
  gain: 'a gain (a gainer splice)',
  splitter: 'a splitter',
  front: 'the OTDR port',
  unknown: 'an event',
};

/** The plain-language answer, built only from a compact find_fault / describe_event tool output. */
export function templateFromCompact(d: Record<string, unknown>): string {
  const f = (d.finding ?? {}) as Record<string, unknown>;
  const lines: string[] = [];
  const type = String(f.type ?? 'unknown');
  const launch = typeof f.launch_m === 'number' && f.launch_m > 0;
  lines.push(
    `The fault is ${WHAT[type] ?? WHAT.unknown}, event ${cleanText(f.event_id, 20)}, at ${dist(f.display_m, true)} on the OTDR: ${dist(f.past_launch_m, true)} past the ${launch ? 'end of the launch cable' : 'OTDR port'} (+/- ${dist(f.plus_minus_m)}).`,
  );
  const parts: string[] = [];
  if (typeof f.loss_db === 'number') parts.push(`loss ${fmt(f.loss_db, 2)} dB`);
  if (typeof f.refl_db === 'number') parts.push(`reflectance ${fmt(f.refl_db, 1)} dB`);
  if (parts.length) lines.push(`It reads ${parts.join(', ')}.`);
  const g = d.grade as AskGrade | null | undefined;
  if (g && typeof g.pass === 'boolean') lines.push(`Verdict: ${g.pass ? 'PASS' : 'FAIL'} against ${cleanText(g.profile, 80)}.`);
  if (typeof d.marked_by_hand === 'string') lines.push(cleanText(d.marked_by_hand, 400));
  const steps = cleanList(d.next_steps, 3, 300);
  if (steps.length) lines.push('Next: ' + steps.join(' '));
  for (const w of cleanList(d.warnings, 3, 600)) lines.push('Warning: ' + w);
  return lines.join(' ');
}

/** The finding as the /v1/ask response carries it, from a compact tool output. */
export function askFindingOf(d: Record<string, unknown>, source: AskFinding['source'], confidence: AskFinding['confidence']): AskFinding {
  const f = (d.finding ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    trace_id: String(d.trace_id ?? ''),
    event_id: String(f.event_id ?? ''),
    type: (typeof f.type === 'string' ? f.type : 'unknown') as AskFinding['type'],
    display_m: num(f.display_m),
    past_launch_m: num(f.past_launch_m),
    launch_m: num(f.launch_m),
    plus_minus_m: num(f.plus_minus_m),
    loss_db: num(f.loss_db),
    refl_db: num(f.refl_db),
    confidence,
    explanation: templateFromCompact(d),
    source,
  };
}

/**
 * What the code says when a model's pick could not be cross-checked and could not be rebuilt at the
 * caller's expected length either. Fixed text: the verdict and next steps never come from a tool call
 * whose arguments the model chose.
 */
export const NO_CROSS_CHECK_STEPS: readonly string[] = [
  'Could not cross-check this finding and could not grade it. Do not act on it alone.',
  'Upload the file again and ask again, or open the trace in the page and read the events yourself.',
  'Shoot the fiber from the other end too: the two distances should add up to the fiber length, which confirms the spot before anyone digs.',
];

/**
 * Only where the event is (and what it reads), from a model-chosen tool result: no verdict, no next steps,
 * no warnings, no confidence. Those depend on the arguments the model chose (a missing expected length
 * weakens the verdict), so they are not taken from it.
 */
export function positionOnly(d: Record<string, unknown>): Record<string, unknown> {
  return {
    trace_id: d.trace_id,
    finding: d.finding,
    ...(typeof d.marked_by_hand === 'string' ? { marked_by_hand: d.marked_by_hand } : {}),
  };
}

export function gradeOf(d: Record<string, unknown>): AskGrade | null {
  const g = d.grade as AskGrade | null | undefined;
  return g && typeof g.pass === 'boolean' ? { pass: g.pass, profile: cleanText(g.profile, 120), summary: cleanText(g.summary, 300) } : null;
}

export function templateAnswer(f: FaultFinding): string {
  return templateFromCompact(compactFinding(f).data);
}

export function deterministicAsk(ctx: ServiceCtx, a: { traceId: string; expectedLengthM?: number }): Promise<AskResult> {
  return withDefaultUnits(ctx.config.defaultUnits, () => deterministicAskIn(ctx, a));
}

async function deterministicAskIn(ctx: ServiceCtx, a: { traceId: string; expectedLengthM?: number }): Promise<AskResult> {
  const t0 = Date.now();
  const f = await findFault(ctx, a);
  const ms = Date.now() - t0;
  const c = compactFinding(f);
  return {
    answer: templateFromCompact(c.data),
    finding: askFindingOf(c.data, 'deterministic', f.confidence),
    fault: { ...findingNumbers(f), report_finding_args: c.data.report_finding_args },
    nextSteps: f.nextSteps,
    grade: f.grade,
    toolTrace: [{ step: 1, tool: 'find_fault', args: brief({ trace_id: a.traceId, ...(a.expectedLengthM !== undefined ? { expected_length_m: a.expectedLengthM } : {}) }), ok: true, ms, summary: brief(c.summary, 400) }],
    model: null,
    api: null,
    usage: null,
    deterministic: true,
    fallback: false,
    steps: 1,
    invalidToolCalls: 0,
    rejectedReports: 0,
    latencyMs: Date.now() - t0,
    warnings: f.warnings,
    traceId: a.traceId,
  };
}
