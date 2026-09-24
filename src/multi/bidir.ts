/**
 * Bidirectional average of two shots of one singlemode fiber, one from each end, at one wavelength.
 *
 * An OTDR reads an event's loss from the backscatter before and after it. Where the fiber after the
 * event scatters more (smaller mode field, another fiber type or reel), the one-way reading is the
 * loss minus half the backscatter step; from the other end it is the loss plus half the step. So
 *
 *   loss = (loss_AB + loss_BA) / 2              the standard method (ANSI/TIA/EIA-455-8, IEC 60793-1-40)
 *   loss_AB - loss_BA = bs_A - bs_B = 20 log10(MFD_B / MFD_A)
 *
 * (backscatter capture scales as 1 / MFD^2; Corning AN3060). A gainer from one end (negative one-way
 * loss) is resolved by the average. Events seen from one end only are flagged with the likely reason
 * (dead zone at the other end, past its end, the fiber end itself, below its threshold); with the
 * other shot's .sor samples the loss there is measured at the mapped position and averaged.
 *
 * Multimode: the average is reported for reference only; the loss of a multimode splice depends on
 * the direction and the launch (EXFO AN043).
 */
import type { AnalyzedTrace, SorFile, TraceEvent } from '../contract.js';
import { alignSummary, alignTraces, mapToB, type AlignOptions, type Alignment } from './align.js';
import {
  addStep, deadZoneM, EPS, f1, f2, f3, fm, isMultimodePair, isReflective, sameLambda, side, usableEvents,
  type EventSide, type ShotInfo, type Step,
} from './common.js';
import { measureLossAt } from './measure.js';
import { DEFAULTS, sources, type Source } from './sources.js';

export interface BidirOptions extends AlignOptions {
  /** the parsed files: an event seen from one end only is then measured at the mapped position on the other */
  sor?: { ab?: SorFile; ba?: SorFile };
  /** one-way readings that differ by this much get a mode field note (default DEFAULTS.mfdNoteDb) */
  mfdNoteDb?: number;
}

export type OneEndReason = 'fiber-end' | 'dead-zone' | 'unresolved' | 'past-end' | 'below-threshold' | 'no-loss-value' | 'not-explained';

export interface BidirEvent {
  /** A->B display metres (the A->B trace's own frame) */
  xM: number;
  /** from the fiber start at A (the A connector) */
  fiberM: number;
  /** the fiber-under-test ends: the A connector, the B connector, or an event in between */
  place: 'a-connector' | 'b-connector' | 'event';
  ab: EventSide | null;
  /** B->A reading, in the B->A trace's own frame */
  ba: EventSide | null;
  lossAbDb: number | null;
  lossBaDb: number | null;
  /** (lossAbDb + lossBaDb) / 2; null when either is missing or the wavelengths differ */
  lossDb: number | null;
  reflAbDb: number | null;
  reflBaDb: number | null;
  /** lossAbDb - lossBaDb: twice the one-way backscatter error */
  oneWayDiffDb: number | null;
  /** backscatter of the fiber toward B minus toward A (dB): lossBaDb - lossAbDb */
  backscatterStepDb: number | null;
  /** MFD toward B / MFD toward A = 10^((lossAbDb - lossBaDb) / 20) */
  mfdRatio: number | null;
  /** position difference between the two readings (m, A->B frame) */
  deltaM: number | null;
  oneEnd: { from: 'ab' | 'ba'; reason: OneEndReason } | null;
  /**
   * The reading from one end includes an event that end could not separate (in its dead zone or within
   * a pulse width): its loss as read from the other end, and the average with it taken out (assumes it
   * reads the same from both ends).
   */
  merged?: { shot: 'ab' | 'ba'; hiddenXM: number; hiddenLossDb: number; correctedLossDb: number | null };
  flags: string[];
  work: string;
  note: string;
}

export interface BidirResult {
  /** true: the averages are the standard bidirectional loss (same wavelength, singlemode) */
  valid: boolean;
  averaging: 'true-loss' | 'multimode-reference-only' | 'invalid-wavelengths';
  wavelengthNm: { ab: number; ba: number };
  length: { fromAM: number | null; fromBM: number | null; differenceM: number | null; toleranceM: number | null; agree: boolean | null; usedM: number | null };
  events: BidirEvent[];
  summary: {
    events: number; averaged: number; abOnly: number; baOnly: number; gainersResolved: number; mfdNotes: number;
    /** sums over the events with both one-way values (average null when the wavelengths differ) */
    eventLossSumDb: { ab: number; ba: number; average: number | null } | null;
  };
  mfdNotes: string[];
  alignment: ReturnType<typeof alignSummary>;
  warnings: string[];
  steps: Step[];
  sources: Source[];
}

function oneEndReason(own: TraceEvent, other: AnalyzedTrace, o: ShotInfo, y: number, tol: number, otherName: string): { reason: OneEndReason; why: string; withId?: string } {
  const evs = usableEvents(other);
  const W = o.pulseWidthM;
  // the far end of the other shot is this event's place: its connector loss needs a receive cable there
  if (o.endM !== null && Math.abs(y - o.endM) <= tol && o.endHow !== 'receive-given' && o.endHow !== 'receive-matched') {
    return { reason: 'fiber-end', why: `this is the far end of ${otherName}: the connector loss there cannot be measured from that end without a receive cable` };
  }
  if (o.endM !== null && y > o.endM + tol) return { reason: 'past-end', why: `past the end of ${otherName} (${fm(o.endM)}): a break, the range, or the dynamic range ran out` };
  if (y < o.startM - tol) return { reason: 'past-end', why: `before the fiber start of ${otherName} (${fm(o.startM)})` };
  // dead zones after reflections on the other shot (its launch connector first)
  const refl = evs.filter((e) => isReflective(e) || e.id === o.startEventId);
  for (const r of refl) {
    const strong = r.saturated || (r.reflDb !== null && r.reflDb >= -30);
    const dz = deadZoneM(o.pulseNs, o.wavelengthNm, strong);
    if (y >= r.xM - 0.5 * W && y - r.xM <= dz) {
      return { reason: 'dead-zone', why: `${fm(Math.max(0, y - r.xM))} after ${r.id === o.startEventId ? 'the launch connector' : 'the reflective event'} ${r.id} on ${otherName}, inside its attenuation dead zone (about ${f1(dz)} m for a ${o.pulseNs} ns pulse)`, withId: r.id };
    }
  }
  if (o.startM === 0 && y <= deadZoneM(o.pulseNs, o.wavelengthNm, true)) return { reason: 'dead-zone', why: `in the front-panel dead zone of ${otherName} (no launch cable)` };
  const close = evs.find((e) => Math.abs(e.xM - y) <= W && e.id !== o.startEventId);
  if (close) return { reason: 'unresolved', why: `within one pulse width (${f1(W)} m) of ${close.id} on ${otherName}: that shot cannot separate the two`, withId: close.id };
  if (own.lossDb !== null && Math.abs(own.lossDb) <= DEFAULTS.oneEndSmallDb.value) {
    return { reason: 'below-threshold', why: `small from this end (${f2(own.lossDb)} dB): from the other end it can read below the event threshold, and at a fiber-type change the backscatter step can cancel it` };
  }
  return { reason: 'not-explained', why: `no event on ${otherName} there and no dead zone or end to explain it: check that trace at ${fm(y)} (this reading may be noise or a ghost)` };
}

/**
 * Bidirectional analysis of shot `ab` (from A) and shot `ba` (from B) of the same fiber. Inputs are
 * labeled views. Positions come back in the A->B trace's display frame.
 */
export function bidirectional(ab: AnalyzedTrace, ba: AnalyzedTrace, opts: BidirOptions = {}): BidirResult {
  const al: Alignment = alignTraces(ab, ba, 'opposite', { ...opts, names: ['the A->B shot', 'the B->A shot'] });
  const steps: Step[] = [...al.steps];
  const warnings: string[] = [...al.warnings];
  const warn = (m: string) => { if (!warnings.includes(m)) warnings.push(m); };
  const A = al.a, B = al.b;
  const mfdNoteDb = opts.mfdNoteDb ?? DEFAULTS.mfdNoteDb.value;

  let averaging: BidirResult['averaging'] = 'true-loss';
  if (!sameLambda(A.wavelengthNm, B.wavelengthNm)) {
    averaging = 'invalid-wavelengths';
    warn(`The two shots are at different wavelengths (${A.wavelengthNm} nm from A, ${B.wavelengthNm} nm from B). A bidirectional average needs the same wavelength from both ends: losses are not averaged. Shoot both ends at the same wavelength.`);
  } else if (isMultimodePair(A.wavelengthNm, B.wavelengthNm) || A.wavelengthNm < 1000) {
    averaging = 'multimode-reference-only';
    warn(`Multimode wavelength (${A.wavelengthNm} nm): the average is shown for reference only. In multimode fiber the loss of a splice depends on the direction of the light and on the launch, so the two-way average is not the true loss (EXFO Application Note 043).`);
  }
  if (A.pulseNs !== B.pulseNs) addStep(steps, 'Pulse widths differ', null, 'ns', `${A.pulseNs} ns from A, ${B.pulseNs} ns from B: fine for averaging; the matching tolerance uses the wider pulse, and events closer than it on the wider-pulse shot merge`);
  addStep(steps, 'Averaging rule', null, '', 'loss = (loss A->B + loss B->A) / 2, one-way values added with their signs (ANSI/TIA/EIA-455-8; Corning AN3060)');

  const tolAt = (x: number) => al.tolerance.baseM + al.tolerance.rel * Math.abs(x);
  const events: BidirEvent[] = [];
  const mfdNotes: string[] = [];
  // events hidden in the other shot's dead zone: that shot's reading of the neighbour includes them
  const swallowed = new Map<string, { xM: number; lossDb: number }>();
  for (const p of al.pairs) {
    if (!Number.isFinite(p.xM)) continue;
    const place: BidirEvent['place'] =
      (p.a && p.a.id === A.startEventId) || (p.b && p.b.id === B.endEventId) ? 'a-connector'
      : (p.a && p.a.id === A.endEventId) || (p.b && p.b.id === B.startEventId) ? 'b-connector' : 'event';
    const flags: string[] = [];
    const notes: string[] = [];
    let lossAb = p.a?.lossDb ?? null;
    let lossBa = p.b?.lossDb ?? null;
    let abOut: EventSide | null = p.a ? side(p.a) : null;
    let baOut: EventSide | null = p.b ? side(p.b) : null;
    let oneEnd: BidirEvent['oneEnd'] = null;

    if (lossAb === null || lossBa === null) {
      const from: 'ab' | 'ba' | null = lossAb !== null ? 'ab' : lossBa !== null ? 'ba' : null;
      if (from) {
        const own = (from === 'ab' ? p.a : p.b) as TraceEvent;
        const other = from === 'ab' ? ba : ab;
        const o = from === 'ab' ? B : A;
        const otherName = from === 'ab' ? 'the B->A shot' : 'the A->B shot';
        const y = from === 'ab' ? mapToB(al.map, p.xM) : p.xM;
        const hasOther = from === 'ab' ? !!p.b : !!p.a;
        let r: { reason: OneEndReason; why: string; withId?: string };
        if (hasOther) {
          const oe = (from === 'ab' ? p.b : p.a) as TraceEvent;
          r = oe.type === 'end'
            ? { reason: 'fiber-end', why: `this is the far end of ${otherName}: the connector loss there cannot be measured from that end without a receive cable` }
            : { reason: 'no-loss-value', why: `${otherName} lists the event (${oe.id}) without a loss value` };
        } else {
          r = oneEndReason(own, other, o, y, tolAt(y), otherName);
        }
        oneEnd = { from, reason: r.reason };
        if (r.withId && own.lossDb !== null) swallowed.set(`${from === 'ab' ? 'ba' : 'ab'}:${r.withId}`, { xM: p.xM, lossDb: own.lossDb });
        flags.push(`${from}-only`, `one-end-${r.reason}`);
        notes.push(`Loss from ${from === 'ab' ? 'A' : 'B'} only: ${r.why}.`);
        // forced measurement at the mapped position on the other trace, when its samples are given
        const otherSor = from === 'ab' ? opts.sor?.ba : opts.sor?.ab;
        if (otherSor && (r.reason === 'below-threshold' || r.reason === 'not-explained' || r.reason === 'no-loss-value')) {
          const m = measureLossAt(otherSor, y);
          if (m !== null) {
            if (from === 'ab') lossBa = m; else lossAb = m;
            flags.push('measured-at-mapped-position');
            notes.push(`Measured on ${otherName} at ${fm(y)} (its own frame): ${f3(m)} dB.`);
            const s: EventSide = { eventId: 'measured', xM: y, type: 'nonreflective', lossDb: m, reflDb: null, measured: true };
            if (from === 'ab') baOut = baOut ?? s; else abOut = abOut ?? s;
          }
        }
      }
    }

    let lossDb: number | null = null, diff: number | null = null, bsStep: number | null = null, mfd: number | null = null;
    let work = '';
    if (lossAb !== null && lossBa !== null) {
      diff = lossAb - lossBa;
      bsStep = lossBa - lossAb;
      mfd = Math.pow(10, diff / 20);
      if (averaging !== 'invalid-wavelengths') {
        lossDb = (lossAb + lossBa) / 2;
        work = `(${f3(lossAb)} + ${f3(lossBa)}) / 2 = ${f3(lossDb)} dB`;
      } else work = `not averaged: ${A.wavelengthNm} nm from A, ${B.wavelengthNm} nm from B`;
      if (lossAb < 0) flags.push('gainer-from-a');
      if (lossBa < 0) flags.push('gainer-from-b');
      if (lossDb !== null && (lossAb < 0 || lossBa < 0)) {
        if (lossDb >= DEFAULTS.negativeAverageDb.value) {
          flags.push('gainer-resolved');
          notes.push(`Gainer from ${lossAb < 0 ? 'A' : 'B'} (${f2(Math.min(lossAb, lossBa))} dB) resolved by the average: the real loss is ${f2(lossDb)} dB.`);
        }
      }
      if (lossDb !== null && lossDb < DEFAULTS.negativeAverageDb.value) {
        flags.push('negative-average');
        notes.push(`The average (${f2(lossDb)} dB) is below zero, which a passive event cannot be: check the pairing of the two events, the wavelengths and the noise.`);
      }
      if (Math.abs(diff) >= mfdNoteDb - EPS) {
        flags.push('mfd-mismatch');
        const n = `At ${fm(p.xM)} the one-way readings differ by ${f2(Math.abs(diff))} dB (${f2(lossAb)} from A, ${f2(lossBa)} from B): the fiber toward ${bsStep > 0 ? 'B' : 'A'} scatters about ${f2(Math.abs(bsStep))} dB more, a mode field ratio MFD_B / MFD_A of about ${mfd.toFixed(3)} (10^(${f2(diff)} / 20)). Typical of a fiber-type change (for example G.652.D to G.657.A1 or G.655) or a reel with a different mode field at a splice.`;
        notes.push(n);
        mfdNotes.push(n);
      }
    } else if (!work) work = 'one-way only: not averaged';

    const fiberM = p.xM - A.startM;
    const e: BidirEvent = {
      xM: p.xM, fiberM, place, ab: abOut, ba: baOut, lossAbDb: lossAb, lossBaDb: lossBa, lossDb,
      reflAbDb: p.a?.reflDb ?? null, reflBaDb: p.b?.reflDb ?? null,
      oneWayDiffDb: diff, backscatterStepDb: bsStep, mfdRatio: mfd, deltaM: p.deltaM, oneEnd, flags, work,
      note: notes.join(' '),
    };
    if (place === 'a-connector') flags.push('a-connector');
    if (place === 'b-connector') flags.push('b-connector');
    events.push(e);
  }

  for (const e of events) {
    for (const shot of ['ab', 'ba'] as const) {
      const sd = shot === 'ab' ? e.ab : e.ba;
      const h = sd && !sd.measured ? swallowed.get(`${shot}:${sd.eventId}`) : undefined;
      if (!h) continue;
      const lossHere = shot === 'ab' ? e.lossAbDb : e.lossBaDb;
      const other = shot === 'ab' ? e.lossBaDb : e.lossAbDb;
      const corrected = lossHere !== null && other !== null && averaging !== 'invalid-wavelengths' ? (other + lossHere - h.lossDb) / 2 : null;
      e.merged = { shot, hiddenXM: h.xM, hiddenLossDb: h.lossDb, correctedLossDb: corrected };
      e.flags.push('includes-hidden-event');
      e.note = [e.note, `The ${shot === 'ab' ? 'A->B' : 'B->A'} reading here (${lossHere !== null ? f2(lossHere) + ' dB' : 'no value'}) includes the ${f2(h.lossDb)} dB event at ${fm(h.xM)} that this shot cannot separate${corrected !== null ? `; without it the average is (${f3(other as number)} + ${f3(lossHere as number)} - ${f3(h.lossDb)}) / 2 = ${f3(corrected)} dB (assuming that event reads the same from both ends)` : ''}.`].filter(Boolean).join(' ');
    }
  }

  const both = events.filter((e) => e.lossAbDb !== null && e.lossBaDb !== null);
  let eventLossSumDb: BidirResult['summary']['eventLossSumDb'] = null;
  if (both.length) {
    const sAb = both.reduce((s, e) => s + (e.lossAbDb as number), 0);
    const sBa = both.reduce((s, e) => s + (e.lossBaDb as number), 0);
    eventLossSumDb = { ab: sAb, ba: sBa, average: averaging === 'invalid-wavelengths' ? null : (sAb + sBa) / 2 };
    addStep(steps, 'Sum of event losses read from A', sAb, 'dB', `${both.length} events with a loss from both ends`);
    addStep(steps, 'Sum of event losses read from B', sBa, 'dB', 'the same events');
    if (eventLossSumDb.average !== null) addStep(steps, 'Sum of averaged event losses', eventLossSumDb.average, 'dB', `(${f3(sAb)} + ${f3(sBa)}) / 2`);
  }
  const summary: BidirResult['summary'] = {
    events: events.length,
    averaged: events.filter((e) => e.lossDb !== null).length,
    abOnly: events.filter((e) => e.oneEnd?.from === 'ab').length,
    baOnly: events.filter((e) => e.oneEnd?.from === 'ba').length,
    gainersResolved: events.filter((e) => e.flags.includes('gainer-resolved')).length,
    mfdNotes: mfdNotes.length,
    eventLossSumDb,
  };
  const len = al.length ?? { fromAM: null, fromBM: null, differenceM: null, toleranceM: null, agree: null, initialM: null, usedM: null };
  return {
    valid: averaging === 'true-loss',
    averaging,
    wavelengthNm: { ab: A.wavelengthNm, ba: B.wavelengthNm },
    length: { fromAM: len.fromAM, fromBM: len.fromBM, differenceM: len.differenceM, toleranceM: len.toleranceM, agree: len.agree, usedM: len.usedM },
    events,
    summary,
    mfdNotes,
    alignment: alignSummary(al),
    warnings,
    steps,
    sources: sources('commscopeGainer', 'corningAN3060', 'exfoAN043'),
  };
}
