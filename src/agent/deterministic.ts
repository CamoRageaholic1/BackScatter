/**
 * Deterministic /v1/ask: find_fault plus a templated plain-language answer. Used when AI_PROVIDER=off
 * and as the fallback (and the cross-check) when a model does not finish with a valid report_finding.
 */
import { compactFinding, findingNumbers } from '../tools/compact.js';
import { FINDING_OUTCOMES, findFault, type FaultFinding, type FindingOutcome } from '../tools/finding.js';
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

const OUTCOMES = new Set(FINDING_OUTCOMES as readonly string[]);

/** The outcome of a compact tool output, or null (a position-only view has none). */
export function outcomeFrom(d: Record<string, unknown>): FindingOutcome | null {
  return typeof d.outcome === 'string' && OUTCOMES.has(d.outcome) ? (d.outcome as FindingOutcome) : null;
}

function concernFrom(d: Record<string, unknown>): AskFinding['concern'] {
  const c = d.concern as Record<string, unknown> | undefined;
  if (!c || (c.check !== 'event loss' && c.check !== 'reflectance') || typeof c.value !== 'number' || typeof c.limit !== 'number') return null;
  return { check: c.check, value: c.value, limit: c.limit, over: c.over === true, marginal: c.marginal === true, ...(typeof c.not_held === 'string' ? { not_held: c.not_held } : {}) };
}

/**
 * The first sentences of the answer: what kind of answer this is and where. Built only from a compact
 * find_fault / describe_event tool output. A marginal connector or a healthy fiber's far end is never
 * called a fault or a break here: only the `break` outcome (the light ends short of the expected length) is.
 */
export function headlineFromCompact(d: Record<string, unknown>): string {
  if (outcomeFrom(d) === 'no_event') return cleanText(d.no_event_text, 400);
  const f = (d.finding ?? {}) as Record<string, unknown>;
  const type = String(f.type ?? 'unknown');
  const what = WHAT[type] ?? WHAT.unknown;
  const id = cleanText(f.event_id, 20);
  const launch = typeof f.launch_m === 'number' && f.launch_m > 0;
  // With a launch cable: the distance past it, then the OTDR's own reading. Without one: a single plain number.
  // (the OTDR marked the end and the trace does not show it: the +/- of a reading says nothing about a place nobody read)
  const litToM = typeof f.light_seen_to_past_launch_m === 'number' ? f.light_seen_to_past_launch_m : null;
  const at = launch
    ? `${dist(f.past_launch_m, true)} past the end of the launch cable (the OTDR reads ${dist(f.display_m, true)}${litToM === null ? `, +/- ${dist(f.plus_minus_m)}` : ''})`
    : `${dist(f.display_m, true)}${litToM === null ? ` (+/- ${dist(f.plus_minus_m)})` : ''}`;
  const marked = litToM === null ? null : `The OTDR marks the end at ${at}, event ${id}, but this trace shows light only to ${dist(litToM, true)}${launch ? ' past the end of the launch cable' : ''}.`;
  const exp = typeof d.expected_length_m === 'number' ? d.expected_length_m : null;
  // (resting on the last light the trace shows and on no reflection: "seems to", at any confidence)
  const litTo = typeof d.light_shown_to_past_launch_m === 'number' ? d.light_shown_to_past_launch_m : null;
  const reaches = `No break found: the fiber ${litTo !== null ? 'seems to reach' : 'reaches'} its expected length (${exp === null ? '?' : dist(exp, true)})`;
  const reached0 = exp !== null && d.reaches_expected_length === true ? `${reaches}. ` : '';
  // cannot tell (src/trace/continuity.ts): the end of the light was found, the far end is not confirmed
  const cannot = exp !== null && d.continuity === 'cannot_tell';
  const fe = typeof d.fiber_end_past_launch_m === 'number' ? `${dist(d.fiber_end_past_launch_m, true)}${launch ? ' past the end of the launch cable' : ''}` : null;
  // a one-sided stretch the break can be in (src/tools/finding.ts pointOf): never a wider symmetric figure
  const basisTxt = launch ? ' past the end of the launch cable' : '';
  const nearR = typeof f.range_near_past_launch_m === 'number' ? f.range_near_past_launch_m : null;
  const farR = typeof f.range_far_past_launch_m === 'number' ? f.range_far_past_launch_m : null;
  const posR = typeof f.past_launch_m === 'number' ? f.past_launch_m : null;
  // (the far side set where the samples first stand at the noise floor: the trace is lit by fiber up to a pulse width before)
  const floorR = typeof f.range_floor_past_launch_m === 'number' ? f.range_floor_past_launch_m : null;
  const farText = farR === null || posR === null || !(farR > posR + 1e-6) ? ''
    : floorR !== null ? ` The trace does not fall to the noise floor until ${dist(floorR, true)}${basisTxt}: the fiber may run on as far as ${dist(farR, true)}${basisTxt}.`
    : ` The reflection's tail hides the next ${dist(farR - posR, true)}: the fiber may run on as far as ${dist(farR, true)}${basisTxt}.`;
  // the far side alone, for words that already say the tail hides fiber (a second "hides the next" would repeat it)
  const farOnlyText = farText && floorR === null ? ` The fiber may run on as far as ${dist(farR, true)}${basisTxt}.` : farText;
  // cannot tell because the pulse cannot resolve the shortfall (src/trace/continuity.ts)
  const pulseNs = typeof d.pulse_ns === 'number' ? d.pulse_ns : null;
  const pulse = pulseNs === null ? 'this' : pulseNs >= 1000 ? `a ${+(pulseNs / 1000).toFixed(1)} us` : `a ${pulseNs} ns`;
  const unresolved = cannot && typeof d.unresolved_shortfall_m === 'number' && typeof d.unresolved_last_m === 'number'
    ? `${dist(d.unresolved_shortfall_m, true)} short of the expected length (${dist(exp, true)}).${floorR !== null ? farText : ''} ${pulse === 'this' ? 'This' : pulse.charAt(0).toUpperCase() + pulse.slice(1)} pulse cannot resolve the last ${dist(d.unresolved_last_m, true)}: this is not proof of a break, and the fiber is not shown reaching its length either. Shoot a shorter pulse or from the far end.`
    : null;
  const rangeText = posR === null ? ''
    : (nearR !== null && nearR < posR - 1e-6 ? ` The trace cannot place this end any closer: the light is proven only to ${dist(nearR, true)}${basisTxt}, so the break may be as near as that.` : '')
      + farText
      + (nearR !== null || farR !== null ? ` Start at ${dist(nearR !== null && nearR < posR ? nearR : posR, true)}${basisTxt}.` : '');
  // the end the shortfall is measured from: where the trace shows the light ending, with the answer's +/-
  const pm = `+/- ${dist(f.plus_minus_m)}`;
  const seenM = typeof d.light_ends_past_launch_m === 'number' ? d.light_ends_past_launch_m : null;
  const seenAt = seenM !== null ? `${dist(seenM, true)}${launch ? ' past the end of the launch cable' : ''} (${pm})` : at;
  const tableEndM = typeof d.table_end_past_launch_m === 'number' ? d.table_end_past_launch_m : null;
  const named = seenM !== null && tableEndM !== null && typeof f.plus_minus_m === 'number' && Math.abs(tableEndM - seenM) > 0.5 * f.plus_minus_m
    ? ` (the event table's end is at ${dist(tableEndM, true)}${launch ? ' past the end of the launch cable' : ''})` : '';
  // a fiber that reaches only by the allowance for records that are a little off says so, in numbers
  const byRecords = typeof d.short_of_expected_m === 'number' && typeof d.records_allowance_m === 'number' && d.short_of_expected_m <= d.records_allowance_m
    ? `, ${dist(d.short_of_expected_m, true)} short of it: inside the ${dist(d.records_allowance_m, true)} allowed for records that are a little off (2 % of the expected length, at least ${dist(50)})` : '';
  // cannot tell because a strong reflection's receiver tail hides the fiber after it (src/trace/continuity.ts)
  const hiddenTail = cannot && typeof d.hidden_from_past_launch_m === 'number' && typeof d.hidden_length_m === 'number'
    ? `hides the next ${dist(d.hidden_length_m, true)} of fiber under its receiver tail at ${pulse === 'this' ? 'this pulse width' : pulse + ' pulse'}, so this trace cannot show whether the fiber goes on to its expected length (${dist(exp, true)}) or breaks there.${farOnlyText} Shoot a shorter pulse or from the far end.`
    : null;
  const hiddenText = hiddenTail ? `the reflection at ${dist(d.hidden_from_past_launch_m as number, true)}${launch ? ' past the end of the launch cable' : ''} ${hiddenTail}` : null;
  // reaching shown by the far end's reflection alone, past where the backscatter is lost in the noise
  // (what was seen: the backscatter to where it is lost, and the far end's reflection; never "the light ends")
  const lc = launch ? ' past the end of the launch cable' : '';
  // cannot tell because the samples prove light only short of an end at the expected length (the same "proven only to"
  // words the range uses)
  const provenTo = cannot && typeof d.proven_only_to_past_launch_m === 'number' ? d.proven_only_to_past_launch_m : null;
  const proofKind = d.proof_end_reflective === true ? 'reflection' : 'end';
  const proofText = (where: string) => `the light is proven only to ${dist(provenTo!, true)}${lc}: the ${proofKind} ${where} is not proof that the fiber under it is whole, so this trace cannot show whether the fiber goes on to its expected length (${dist(exp, true)}) or breaks before it.`;
  const reflAt = typeof d.reached_by_reflection_past_launch_m === 'number' ? d.reached_by_reflection_past_launch_m : null;
  const bsTo = typeof d.backscatter_seen_to_past_launch_m === 'number' ? d.backscatter_seen_to_past_launch_m : null;
  const reflRecords = (reflAt !== null || litTo !== null) && typeof d.short_of_expected_m === 'number' && typeof d.records_allowance_m === 'number' && d.short_of_expected_m <= d.records_allowance_m
    ? `, ${dist(d.short_of_expected_m, true)} short of the expected length: inside the ${dist(d.records_allowance_m, true)} allowed for records that are a little off (2 % of the expected length, at least ${dist(50)})` : '';
  const byReflection = reflAt !== null
    ? ` ${bsTo !== null ? `The backscatter is seen to ${dist(bsTo, true)}${lc} and is lost in the noise after it; a` : 'No backscatter is seen to the far end; a'} reflection at ${dist(reflAt, true)}${lc} shows the light reaching the far end${reflRecords}.`
    // (a receiver still recovering can look like light there, decibels over the noise: said as what it looks like, whatever the confidence)
    : litTo !== null ? ` ${bsTo !== null && bsTo < litTo ? `The trace looks like fiber to about ${dist(bsTo, true)}${lc}; what` : 'What'} looks like the last light is at ${dist(litTo, true)}${lc}, but it can also be the instrument recovering from a reflection: confirm it from the far end before you rely on it.${reflRecords ? ` That is ${reflRecords.slice(2)}.` : ''}` : '';
  // (a fiber that reaches only by the records allowance says so whatever the picked event is)
  // cannot tell because the light is seen to the end of the record, which ends before the trace reaches the noise floor
  // (src/trace/analyze.ts: the range set shorter than the fiber): where the record ends is where the light is last seen
  const endOfRecord = cannot && d.end_of_record === true;
  // (a record that runs past the expected length still proves no light against a floor, and its end is not the fiber's)
  const recordPast = endOfRecord && typeof d.fiber_end_past_launch_m === 'number' && exp !== null && d.fiber_end_past_launch_m > exp;
  const recordText = (where: string) => recordPast
    ? `The far end is not confirmed: the record ends at ${where}, past the expected length (${dist(exp, true)}), before the trace reaches the noise floor, so this trace cannot prove the light against the floor or show where the fiber ends. Shoot again with a longer range.`
    : `The far end is not confirmed: the record ends at ${where}, before the trace reaches the noise floor, so this trace cannot show whether the fiber goes on to its expected length (${dist(exp, true)}) or breaks before it. This is not proof of a break. Shoot again with a longer range.`;
  const reached = reached0 && byRecords && seenM !== null && !byReflection ? `No break found: the fiber reaches its expected length (${dist(exp, true)}); the light ends at ${seenAt}${named}${byRecords}. ` : reached0;
  // cannot tell because no end is seen inside the record and the light is not shown to the expected end (noEndShortfall)
  const recM = cannot && typeof d.record_end_past_launch_m === 'number' ? d.record_end_past_launch_m : null;
  const markM = typeof d.end_marker_past_record_m === 'number' ? d.end_marker_past_record_m : null;
  const noEndText = recM === null || exp === null ? null
    : `The far end is not confirmed: ${d.end_at_record_end === true ? `the light is last seen ${seenM !== null ? `at ${dist(seenM, true)}${lc}, ` : ''}near the end of the record` : markM === null ? 'no end of the light was found' : `the OTDR's end marker (${dist(markM, true)}${lc}) is past the last sample, and a marker is not light`}, and ${recM < exp
      ? `the record ends at ${dist(recM, true)}${lc}, before the expected length (${dist(exp, true)}), so this trace cannot show whether the fiber goes on or breaks past there`
      : `the trace does not prove light as far as the expected length (${dist(exp, true)})`}. This is not proof of a break. Shoot again with a longer range. `;
  const notConfirmed = noEndText ? noEndText : hiddenText ? `The far end is not confirmed: ${hiddenText} `
    : provenTo !== null ? `The far end is not confirmed: ${proofText(seenM !== null ? 'at ' + dist(seenM, true) + lc : 'where the light ends')}${farOnlyText} Shoot a shorter pulse or from the far end. `
    : unresolved && fe ? `The light ends at ${seenAt}${named}, ${unresolved} `
    : endOfRecord && fe ? `${recordText(fe)} `
    : cannot && fe ? `The far end is not confirmed: this trace shows no light past ${fe}, short of the expected length (${dist(exp, true)}), and that is not proof of a break either.${farText} ` : '';
  switch (outcomeFrom(d)) {
    case 'break': {
      const short = exp !== null && typeof f.past_launch_m === 'number' ? `, ${dist(exp - f.past_launch_m, true)} short of the expected length (${dist(exp, true)})` : '';
      const recordM = typeof d.record_ends_past_launch_m === 'number' ? d.record_ends_past_launch_m : null;
      const shortRecord = recordM === null ? '' : ` The record stops at ${dist(recordM, true)}${basisTxt}, before the expected length, so the range may simply be too short: shoot again with a longer range before anyone digs.`;
      return `Break: the light ends at ${at}${short}, event ${id}.${rangeText}${shortRecord}`;
    }
    case 'end_of_fiber':
      return exp === null
        // (with no expected length, a record that ends before the trace reaches the noise floor shows no end of the fiber;
        // `at` is written with fmtDist, so it follows the unit)
        ? d.end_of_record === true
          ? `The end of the fiber is not seen: the record ends at ${at}, event ${id}, before the trace reaches the noise floor. This is not proof of a break. Shoot again with a longer range (1.5 to 2 times the fiber length).`
          : marked ? `${marked} This is not proof of a break; enter the expected length to check for one.`
          : `Far end of the light at ${at}, event ${id}. This is not proof of a break; enter the expected length to check for one.`
        : noEndText
          ? noEndText.trim()
        : hiddenText
          // (where the event named is the table's end and the trace shows the light ending elsewhere, the light's
          // end and the table's are both given: the marker is no proof of light, review 10)
          ? `The light ends at a reflection at ${named ? seenAt + named : at}, event ${id}, which ${hiddenTail}`
        : provenTo !== null
          ? `The light ends ${d.proof_end_reflective === true ? 'at a reflection ' : ''}at ${named ? seenAt + named : at}, event ${id}, but ${proofText('there')}${farOnlyText} Shoot a shorter pulse or from the far end.`
        : unresolved
          ? `The light ends at ${seenAt}, event ${id}${named}, ${unresolved}`
        : endOfRecord
          ? recordText(`${seenAt}${named}, event ${id}`)
        : d.far_end_not_confirmed === true && marked
          ? `The far end is not confirmed. ${marked} The expected length is ${dist(exp, true)}. This is not proof of a break.${rangeText}`
        : d.far_end_not_confirmed === true
          ? `The far end is not confirmed: this trace shows no light past ${at}, event ${id}, short of the expected length (${dist(exp, true)}). This is not proof of a break.${rangeText}`
          : `The light fades into the noise at ${at}, event ${id}, short of the expected length (${dist(exp, true)}). This is not proof of a break: the shot may not reach that far.${farText}`;
    case 'reaches_expected':
      return type === 'end'
        ? byReflection
          ? `${reaches}.${byReflection} The answer names event ${id}, at ${at}.`
          : byRecords
          ? `No break found: the fiber reaches its expected length (${exp === null ? '?' : dist(exp, true)}); the light ends at ${seenAt}, event ${id}${named}${byRecords}.${byReflection}`
          : `No break found: the fiber reaches its expected length (${exp === null ? '?' : dist(exp, true)}); the light ends at ${at}, event ${id}.${byReflection}`
        : `${reached || 'No break found. '}${byReflection ? byReflection.trim() + ' ' : ''}The largest event is ${what}, event ${id}, at ${at}, under its limits.`;
    case 'event_of_concern': {
      const c = (d.concern ?? {}) as Record<string, unknown>;
      const check = c.check === 'reflectance' ? 'reflectance' : 'loss';
      const fixed = (x: unknown, dp: number) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(dp) : '?');
      const v = `${fixed(c.value, check === 'reflectance' ? 1 : 2)} dB`;
      const lim = `${fixed(c.limit, check === 'reflectance' ? 1 : 2)} dB`;
      // (a reading the grade excused or did not check is never said to be over the limit)
      const held = typeof c.not_held === 'string' ? c.not_held : null;
      const rel = held ?? (c.over === true ? (c.marginal === true ? `just over the ${lim} limit (marginal)` : `over the ${lim} limit`) : `close to the ${lim} limit (marginal)`);
      return `${reached}${reached && byReflection ? byReflection.trim() + ' ' : ''}${notConfirmed}${c.marginal === true && !held ? 'Marginal event' : 'Event of concern'}${held && !reached && /open end of the fiber|stretch ends at/.test(held) ? '' : ', not a break'}: ${what}, event ${id}, at ${at}. Its ${check} reads ${v}, ${rel}.`;
    }
    case 'marked_fault':
      return `Marked by hand as the fault: ${what}, event ${id}, at ${at}.`;
    case 'no_clear_fault':
      return notConfirmed
        ? `${notConfirmed}No event is near its limit; the largest event is ${what}, event ${id}, at ${at}.`
        : `No clear fault: no end of the light was found and no event is near its limit. The largest event is ${what}, event ${id}, at ${at}.`;
    default:
      return `The pick is ${what}, event ${id}, at ${at}.`;
  }
}

/** The plain-language answer, built only from a compact find_fault / describe_event tool output. */
export function templateFromCompact(d: Record<string, unknown>): string {
  const f = (d.finding ?? {}) as Record<string, unknown>;
  const lines: string[] = [headlineFromCompact(d)];
  // (the value an event of concern is judged on is already in the headline)
  const said = outcomeFrom(d) === 'event_of_concern' ? String(((d.concern ?? {}) as Record<string, unknown>).check ?? '') : '';
  const parts: string[] = [];
  if (typeof f.loss_db === 'number' && said !== 'event loss') parts.push(`loss ${fmt(f.loss_db, 2)} dB`);
  if (typeof f.refl_db === 'number' && said !== 'reflectance') parts.push(`reflectance ${fmt(f.refl_db, 1)} dB`);
  if (parts.length) lines.push(`It reads ${parts.join(', ')}.`);
  const g = d.grade as AskGrade | null | undefined;
  // The verdict is the grade's (with its reason) or the ends-short check's; never inferred from the pick.
  if (g && typeof g.pass === 'boolean') {
    const why = cleanText(g.summary, 300);
    lines.push(why ? `Verdict: ${why}` : `Verdict: ${g.pass ? 'PASS' : 'FAIL'} against ${cleanText(g.profile, 80)}.`);
  }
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
    ...(typeof f.range_from_m === 'number' && typeof f.range_to_m === 'number' ? { range_from_m: f.range_from_m, range_to_m: f.range_to_m } : {}),
    ...(typeof f.light_seen_to_past_launch_m === 'number' ? { light_seen_to_past_launch_m: f.light_seen_to_past_launch_m } : {}),
    ...(d.reaches_expected_length === true && typeof d.light_shown_to_past_launch_m === 'number' ? { light_shown_to_past_launch_m: d.light_shown_to_past_launch_m } : {}),
    loss_db: num(f.loss_db),
    refl_db: num(f.refl_db),
    confidence,
    outcome: outcomeFrom(d),
    headline: headlineFromCompact(d),
    concern: concernFrom(d),
    reaches_expected: typeof d.reaches_expected_length === 'boolean' ? d.reaches_expected_length : null,
    ...(d.continuity === 'reaches' || d.continuity === 'break' || d.continuity === 'cannot_tell' ? { continuity: d.continuity } : {}),
    explanation: templateFromCompact(d),
    source,
  };
}

/**
 * Only where the event is (and what it reads), from a model-chosen tool result: no verdict, no next steps,
 * no warnings, no confidence. Those depend on the arguments the model chose (a missing expected length
 * weakens the verdict), so they are not taken from it.
 */
export function positionOnly(d: Record<string, unknown>): Record<string, unknown> {
  return {
    trace_id: d.trace_id,
    finding: d.finding,
    ...(typeof d.expected_length_m === 'number' ? { expected_length_m: d.expected_length_m } : {}),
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
    outcome: f.outcome,
    headline: headlineFromCompact(c.data),
    ...(f.outcome === 'no_event'
      ? { finding: null, continuity: c.data.continuity as 'reaches' | 'cannot_tell', fault: null }
      : { finding: askFindingOf(c.data, 'deterministic', f.confidence), fault: { ...findingNumbers(f), report_finding_args: c.data.report_finding_args } }),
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
