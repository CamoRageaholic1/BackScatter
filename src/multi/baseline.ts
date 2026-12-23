/**
 * Baseline comparison: an acceptance (or earlier) shot of a fiber against a current shot of the same
 * fiber, direction and wavelength. What changed, ranked, with the top change marked as the likely
 * fault:
 *   fiber shorter      the current trace ends before the baseline's end: a break there
 *   new event          an event the baseline does not have (a new bend, crush, crack)
 *   loss changed       the same event now loses more (or less) than the threshold
 *   reflectance        the same event reflects more or less, or has become reflective (a crack opening)
 *   gone               a baseline event the current shot does not show (repaired, re-spliced, or masked)
 *   fiber longer       the current trace runs past the baseline's end (re-routed, or the baseline stopped short)
 * With both .sor files, the aligned sample difference (current - baseline) shows where the current
 * trace steps down against the baseline, which confirms a change or finds one neither event table lists.
 *
 * Thresholds are named defaults (DEFAULTS.lossChangeDb, reflChangeDb, newEventMinDb), overridable.
 */
import type { AnalyzedTrace, SorFile, TraceEvent } from '../contract.js';
import { alignSummary, alignTraces, mapToA, tolAt, type AlignOptions } from './align.js';
import { addStep, deadZoneM, EPS, f1, f2, f3, fm, isReflective, sameLambda, sgn2, side, type EventSide, type Step } from './common.js';
import { traceDifference, type TraceDifference } from './measure.js';
import { DEFAULTS } from './sources.js';

export interface BaselineOptions extends AlignOptions {
  /** event loss change that counts (dB); default DEFAULTS.lossChangeDb */
  lossChangeDb?: number;
  /** reflectance change that counts (dB); default DEFAULTS.reflChangeDb */
  reflChangeDb?: number;
  /** a new or gone non-reflective event smaller than this is not listed (dB); default DEFAULTS.newEventMinDb */
  newEventMinDb?: number;
  /** the parsed files, for the sample-level difference */
  sor?: { baseline?: SorFile; current?: SorFile };
}

export type ChangeKind = 'fiber-shorter' | 'fiber-longer' | 'new-event' | 'gone-event' | 'loss-increased' | 'loss-decreased' | 'reflectance-changed' | 'became-reflective' | 'trace-step';

export interface BaselineChange {
  rank: number;
  kind: ChangeKind;
  /** current trace display metres (what a fault locator takes) */
  xM: number;
  /** the baseline's own display metres */
  baselineXM: number | null;
  /** from the current shot's fiber start */
  fiberM: number;
  baseline: EventSide | null;
  current: EventSide | null;
  deltaLossDb: number | null;
  deltaReflDb: number | null;
  score: number;
  likelyFault: boolean;
  /** the sample difference shows a step here (null: not computed) */
  confirmedBySamples: boolean | null;
  work: string;
  note: string;
}

export interface BaselineResult {
  /** false when the wavelengths differ (losses and reflectances are not compared) */
  comparable: boolean;
  changes: BaselineChange[];
  topChange: BaselineChange | null;
  /** matched events with no change over the thresholds, and small unmatched ones not listed */
  unchanged: number;
  minor: number;
  hiddenPastEnd: Array<{ eventId: string; baselineXM: number; xM: number }>;
  end: { baselineEndM: number | null; currentEndM: number | null; differenceM: number | null; verdict: 'same' | 'shorter' | 'longer' | 'unknown'; note: string };
  difference: TraceDifference | null;
  thresholds: { lossChangeDb: number; reflChangeDb: number; newEventMinDb: number; source: string };
  alignment: ReturnType<typeof alignSummary>;
  warnings: string[];
  steps: Step[];
}

const describe = (e: TraceEvent) => `${e.lossDb !== null ? f2(e.lossDb) + ' dB' : 'no loss value'}${e.reflDb !== null ? `, ${f1(e.reflDb)} dB reflectance` : ''}`;

/** Compare a current shot against a baseline of the same fiber (labeled views). Positions in the current trace's frame. */
export function compareBaseline(baseline: AnalyzedTrace, current: AnalyzedTrace, opts: BaselineOptions = {}): BaselineResult {
  const al = alignTraces(current, baseline, 'same', { ...opts, names: ['the current shot', 'the baseline'] });
  const steps: Step[] = [...al.steps];
  const warnings: string[] = [...al.warnings];
  const warn = (m: string) => { if (!warnings.includes(m)) warnings.push(m); };
  const C = al.a, B = al.b;
  const lossThr = opts.lossChangeDb ?? DEFAULTS.lossChangeDb.value;
  const reflThr = opts.reflChangeDb ?? DEFAULTS.reflChangeDb.value;
  const newMin = opts.newEventMinDb ?? DEFAULTS.newEventMinDb.value;
  const given = opts.lossChangeDb !== undefined || opts.reflChangeDb !== undefined || opts.newEventMinDb !== undefined;
  addStep(steps, 'Thresholds', lossThr, 'dB', `loss change >= ${f2(lossThr)} dB, reflectance change >= ${f1(reflThr)} dB, new or gone non-reflective event >= ${f2(newMin)} dB (${given ? 'given' : 'named defaults'})`);

  // ── mismatches that change what can be compared
  const comparable = sameLambda(C.wavelengthNm, B.wavelengthNm);
  if (!comparable) warn(`The baseline is at ${B.wavelengthNm} nm and the current shot at ${C.wavelengthNm} nm: event losses and reflectances differ with wavelength, so only positions, new or gone events and the fiber end are compared. Compare against a baseline at the same wavelength.`);
  if (C.pulseNs !== B.pulseNs) warn(`The pulse width differs (${B.pulseNs} ns baseline, ${C.pulseNs} ns now): events closer than the wider pulse merge, dead zones differ, and small events can appear or disappear. Re-shoot with the baseline's pulse to confirm small changes.`);

  const tol = (x: number) => tolAt(al, x);
  const curEnd = C.endM, baseEnd = B.endM !== null ? mapToA(al.map, B.endM) : null;
  let end: BaselineResult['end'] = { baselineEndM: baseEnd, currentEndM: curEnd, differenceM: null, verdict: 'unknown', note: 'One of the traces has no end.' };
  const changes: BaselineChange[] = [];
  const hidden: BaselineResult['hiddenPastEnd'] = [];
  let unchanged = 0, minor = 0;
  const push = (c: Omit<BaselineChange, 'rank' | 'likelyFault' | 'confirmedBySamples' | 'fiberM'>) => changes.push({ ...c, rank: 0, likelyFault: false, confirmedBySamples: null, fiberM: c.xM - C.startM });
  const isEndOf = (e: TraceEvent | null, id: string | null) => !!e && !!id && e.id === id;

  if (curEnd !== null && baseEnd !== null) {
    const d = curEnd - baseEnd, t = tol(baseEnd);
    const atEnd = al.pairs.find((p) => isEndOf(p.a, C.endEventId) && p.b && !isEndOf(p.b, B.endEventId));
    if (d < -t) {
      end = { baselineEndM: baseEnd, currentEndM: curEnd, differenceM: d, verdict: 'shorter', note: `The current trace ends at ${fm(curEnd)}, ${fm(-d)} short of the baseline's end (${fm(baseEnd)}): the fiber is broken there${atEnd ? ` (at the baseline's event ${atEnd.b!.id}, ${describe(atEnd.b!)}: a known point such as a splice case)` : ''}.` };
      const ce = al.pairs.find((p) => isEndOf(p.a, C.endEventId))?.a ?? null;
      push({ kind: 'fiber-shorter', xM: curEnd, baselineXM: atEnd?.b?.xM ?? null, baseline: atEnd?.b ? side(atEnd.b) : null, current: ce ? side(ce) : null, deltaLossDb: null, deltaReflDb: null, score: 100 + (baseEnd - curEnd) / 1e5, work: `${fm(curEnd)} - ${fm(baseEnd)} = ${fm(d)} (tolerance ${fm(t)})`, note: end.note });
    } else if (d > t) {
      end = { baselineEndM: baseEnd, currentEndM: curEnd, differenceM: d, verdict: 'longer', note: `The current trace runs ${fm(d)} past the baseline's end (${fm(curEnd)} vs ${fm(baseEnd)}): re-routed or extended fiber, or the baseline stopped short (range or end threshold).` };
      push({ kind: 'fiber-longer', xM: curEnd, baselineXM: B.endM, baseline: null, current: null, deltaLossDb: null, deltaReflDb: null, score: 0.5, work: `${fm(curEnd)} - ${fm(baseEnd)} = ${d > 0 ? '+' : ''}${fm(d)} (tolerance ${fm(t)})`, note: end.note });
    } else {
      end = { baselineEndM: baseEnd, currentEndM: curEnd, differenceM: d, verdict: 'same', note: `Both end at the same place (${fm(curEnd)}; difference ${fm(d)}, tolerance ${fm(t)}).` };
    }
    addStep(steps, 'End difference (current - baseline)', d, 'm', end.note);
  }

  for (const p of al.pairs) {
    if (!Number.isFinite(p.xM)) continue;
    const c = p.a, b = p.b;
    const cEnd = isEndOf(c, C.endEventId), bEnd = isEndOf(b, B.endEventId);
    // baseline events past a current break are hidden, not gone
    if (!c && b && end.verdict === 'shorter' && curEnd !== null && p.xM > curEnd + tol(p.xM)) {
      hidden.push({ eventId: b.id, baselineXM: b.xM, xM: p.xM });
      continue;
    }
    if ((cEnd && !b) || (bEnd && !c) || (cEnd && b && !bEnd)) continue; // the end change covers these
    if (c && b) {
      const dl = comparable && c.lossDb !== null && b.lossDb !== null ? c.lossDb - b.lossDb : null;
      // (a number on an event coded non-reflective is no reflection to compare)
      const dr = comparable && c.reflDb !== null && b.reflDb !== null && isReflective(c) && isReflective(b) ? c.reflDb - b.reflDb : null;
      let listed = false;
      if (dl !== null && Math.abs(dl) >= lossThr - EPS && !(cEnd && bEnd)) {
        listed = true;
        push({ kind: dl > 0 ? 'loss-increased' : 'loss-decreased', xM: p.xM, baselineXM: b.xM, baseline: side(b), current: side(c), deltaLossDb: dl, deltaReflDb: dr, score: dl > 0 ? dl : 0.3 * -dl,
          work: `${f3(c.lossDb!)} - ${f3(b.lossDb!)} = ${sgn2(dl)} dB (threshold ${f2(lossThr)} dB)`,
          note: dl > 0 ? `The event at ${fm(p.xM)} now loses ${f2(dl)} dB more than in the baseline (${describe(b)} then, ${describe(c)} now): a splice or connector degrading, or a new bend at it.` : `The event at ${fm(p.xM)} loses ${f2(-dl)} dB less than in the baseline: repaired or re-made.` });
      }
      if (dr !== null && Math.abs(dr) >= reflThr - EPS) {
        listed = true;
        push({ kind: 'reflectance-changed', xM: p.xM, baselineXM: b.xM, baseline: side(b), current: side(c), deltaLossDb: dl, deltaReflDb: dr, score: Math.abs(dr) / 10 + (dr > 0 ? 0.05 : 0),
          work: `${f1(c.reflDb!)} - ${f1(b.reflDb!)} = ${dr > 0 ? '+' : ''}${f1(dr)} dB (threshold ${f1(reflThr)} dB)`,
          note: dr > 0 ? `The reflection at ${fm(p.xM)} is ${f1(dr)} dB stronger than in the baseline: a dirty, damaged or loosened connector, or a crack opening.` : `The reflection at ${fm(p.xM)} is ${f1(-dr)} dB weaker than in the baseline: cleaned, re-terminated, or now mated.` });
      } else if (comparable && !isReflective(b) && c.reflDb !== null && isReflective(c) && c.type !== 'launch' && !cEnd) {
        listed = true;
        push({ kind: 'became-reflective', xM: p.xM, baselineXM: b.xM, baseline: side(b), current: side(c), deltaLossDb: dl, deltaReflDb: null, score: 0.4 + Math.max(0, dl ?? 0),
          work: `baseline non-reflective, now ${f1(c.reflDb)} dB`, note: `The event at ${fm(p.xM)} was non-reflective in the baseline and now reflects (${f1(c.reflDb)} dB): a crack or a partial break opening at a splice.` });
      }
      if (!listed) unchanged++;
      continue;
    }
    if (c && !b) {
      const sig = (c.lossDb !== null && Math.abs(c.lossDb) >= newMin - EPS) || isReflective(c);
      if (!sig) { minor++; continue; }
      const loss = c.lossDb ?? 0;
      push({ kind: 'new-event', xM: p.xM, baselineXM: null, baseline: null, current: side(c), deltaLossDb: c.lossDb, deltaReflDb: null, score: (loss >= 0 ? loss : 0.5 * -loss) + (isReflective(c) ? 0.3 : 0),
        work: `${c.lossDb !== null ? f3(c.lossDb) : '?'} - 0 = ${c.lossDb !== null ? sgn2(c.lossDb) : '?'} dB (no event in the baseline within ${fm(tol(p.xM))})`,
        note: `New event at ${fm(p.xM)} (${describe(c)}) that the baseline does not have${isReflective(c) ? ': reflective, a crack, a mechanical splice or a connector' : ': a new bend, crush or damaged splice'}.` });
      continue;
    }
    if (b && !c) {
      const sig = (b.lossDb !== null && Math.abs(b.lossDb) >= newMin - EPS) || isReflective(b);
      if (!sig) { minor++; continue; }
      push({ kind: 'gone-event', xM: p.xM, baselineXM: b.xM, baseline: side(b), current: null, deltaLossDb: b.lossDb !== null ? -b.lossDb : null, deltaReflDb: null, score: 0.3 * Math.abs(b.lossDb ?? 0) + 0.05,
        work: `baseline ${describe(b)}; nothing within ${fm(tol(p.xM))} now`,
        note: `The baseline's event at ${fm(p.xM)} (${describe(b)}) is not on the current trace: repaired or re-spliced, or hidden in a dead zone of the current shot.` });
    }
  }

  // ── sample-level difference over the aligned traces
  let difference: TraceDifference | null = null;
  if (opts.sor?.baseline && opts.sor?.current) {
    const W = Math.max(C.pulseWidthM, B.pulseWidthM);
    const dz = deadZoneM(Math.max(C.pulseNs, B.pulseNs), C.wavelengthNm, true);
    const from = Math.max(C.startM, mapToA(al.map, B.startM)) + dz + 2 * W;
    const lastB = baseEnd ?? mapToA(al.map, B.traceEndM ?? 0);
    const to = end.verdict === 'shorter' ? lastB - 2 * W : Math.min(curEnd ?? lastB, lastB) - 2 * W;
    difference = traceDifference(opts.sor.baseline, opts.sor.current, al.map, { fromM: from, toM: to });
    if (difference) {
      steps.push(...difference.steps);
      const st = difference.largestStep;
      if (st) {
        const near = (c: BaselineChange) => Math.abs(c.xM - st.xM) <= tol(st.xM) + difference!.gapM;
        for (const c of changes) c.confirmedBySamples = near(c) && st.stepDb >= 0.5 * lossThr;
        if (st.stepDb >= lossThr - EPS && !changes.some(near)) {
          push({ kind: 'trace-step', xM: st.xM, baselineXM: (st.xM - al.map.c) / al.map.k, baseline: null, current: null, deltaLossDb: st.stepDb, deltaReflDb: null, score: 0.9 * st.stepDb,
            work: `median difference before - after = ${sgn2(st.stepDb)} dB`, note: `The current trace loses ${f2(st.stepDb)} dB more than the baseline at about ${fm(st.xM)}, where neither event table lists a change: look for a bend or crush there.` });
          changes[changes.length - 1].confirmedBySamples = true;
        }
      }
    } else {
      addStep(steps, 'Sample difference', null, '', 'not computed: the aligned span is too short or below the noise floor');
    }
  }

  changes.sort((p, q) => q.score - p.score || p.xM - q.xM);
  changes.forEach((c, i) => { c.rank = i + 1; });
  const top = changes[0] ?? null;
  if (top) {
    top.likelyFault = true;
    addStep(steps, 'Likely fault', top.xM, 'm', `${top.kind} at ${fm(top.xM)} on the current trace (${top.work})`);
  } else {
    addStep(steps, 'Likely fault', null, 'm', 'no change over the thresholds');
  }
  if (hidden.length) addStep(steps, 'Baseline events past the break', hidden.length, '', 'not on the current trace because the light stops at the break; not counted as gone');

  return {
    comparable, changes, topChange: top, unchanged, minor, hiddenPastEnd: hidden, end, difference,
    thresholds: { lossChangeDb: lossThr, reflChangeDb: reflThr, newEventMinDb: newMin, source: given ? 'given' : 'named defaults' },
    alignment: alignSummary(al), warnings, steps,
  };
}
