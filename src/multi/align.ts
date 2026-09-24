/**
 * Alignment core: match the events of two traces of the same fiber.
 *
 *  same direction      x_a = s x_b + c, s = IOR conversion (same wavelength only), c = the launch
 *                      difference, then a small shift estimated from the events themselves
 *  opposite directions x_a = start_a + L - s (x_b - start_b): B->A positions become L - x in fiber
 *                      coordinates, L the fiber length estimated from the two ends (and checked
 *                      against each other), refined by the events
 *
 * The fiber under test on each shot runs from its fiber start (the labeled or detected launch cable
 * end, else the front panel) to its far end (a labeled end, a receive cable, else the end of the
 * trace). A receive cable is found when the trace has an event at (end - the other shot's launch
 * length): the box that launched the other shot stayed at its end as this shot's receive cable.
 *
 * Two readings of one event are the same event when they are within the matching tolerance (the rule
 * the single-trace analysis uses, max(2 W, 5 m, 2 dx), with the wider pulse and coarser spacing of the
 * two, plus a distance-scale term). Matching is one-to-one, closest first.
 */
import type { AnalyzedTrace, TraceEvent } from '../contract.js';
import { DEFAULTS } from './sources.js';
import {
  addStep, f1, f2, fiberEvents, fm, idsDiffer, locationsRelation, matchPoints, median, sameLambda, shotInfo, tolerance,
  type ShotInfo, type Step,
} from './common.js';

export interface AlignOptions {
  /** base matching tolerance (m) instead of max(2 W, 5 m, 2 dx) */
  tolM?: number;
  /** largest correction to the initial mapping searched for (m); default max(3 x tolerance, 30 m) */
  maxShiftM?: number;
  /** receive cable length (display m) at the far end of each shot, when known */
  receiveM?: { a?: number; b?: number };
  /** how notes name the two traces */
  names?: [string, string];
}

/** x_a = k x_b + c (display metres of trace a from display metres of trace b). */
export interface LinearMap { k: number; c: number }

export const mapToA = (m: LinearMap, xB: number) => m.k * xB + m.c;
export const mapToB = (m: LinearMap, xA: number) => (xA - m.c) / m.k;

export interface AlignedPair {
  a: TraceEvent | null;
  b: TraceEvent | null;
  /** position in trace a's display frame (a's own reading when a has the event) */
  xM: number;
  /** b's reading mapped into a's frame */
  bMappedM: number | null;
  /** a.xM - bMappedM */
  deltaM: number | null;
}

export interface Alignment {
  direction: 'same' | 'opposite';
  a: ShotInfo;
  b: ShotInfo;
  /** false when there was nothing to map by (opposite directions, no far end on either trace) */
  mapped: boolean;
  map: LinearMap;
  /** IOR conversion applied to b's distances (ior_b / ior_a); 1 when not applied */
  scale: number;
  /** correction found from the events on top of the initial map (m), and how many event pairs agreed on it */
  shiftM: number;
  shiftPairs: number;
  tolerance: { baseM: number; rel: number; note: string };
  /** opposite directions: fiber length from each end, their agreement and the length used */
  length?: { fromAM: number | null; fromBM: number | null; differenceM: number | null; toleranceM: number | null; agree: boolean | null; initialM: number | null; usedM: number | null };
  pairs: AlignedPair[];
  matched: number;
  onlyA: number;
  onlyB: number;
  warnings: string[];
  steps: Step[];
}

function nearestEvent(t: AnalyzedTrace, s: ShotInfo, x: number, tol: number, pred: (e: TraceEvent) => boolean): TraceEvent | null {
  let best: TraceEvent | null = null;
  for (const e of fiberEvents(t, { ...s, endM: null }, tol)) {
    if (!pred(e) || Math.abs(e.xM - x) > tol) continue;
    if (!best || Math.abs(e.xM - x) < Math.abs(best.xM - x)) best = e;
  }
  return best;
}

/** Receive cable at the far end of shot s: given, or matched to the other shot's launch length. */
function applyReceive(t: AnalyzedTrace, s: ShotInfo, givenM: number | undefined, otherLaunchM: number, tol: number, steps: Step[]): void {
  if (s.endHow === 'labeled' || s.traceEndM === null) return;
  const notStart = (e: TraceEvent) => e.id !== s.startEventId && e.type !== 'end';
  if (givenM !== undefined && givenM > 0) {
    const target = s.traceEndM - givenM;
    const e = nearestEvent(t, s, target, tol, notStart);
    s.endM = e ? e.xM : target;
    s.endEventId = e ? e.id : null;
    s.endHow = 'receive-given';
    s.lengthM = s.endM - s.startM;
    addStep(steps, `${s.label}: far end of the fiber (receive cable given)`, s.endM, 'm', `trace end ${fm(s.traceEndM)} - receive cable ${fm(givenM)} = ${fm(target)}${e ? `; the event there (${e.id}) is the far-end connector` : '; no event there, the computed point is used'}`);
    return;
  }
  if (!(otherLaunchM > tol)) return;
  const target = s.traceEndM - otherLaunchM;
  if (!(target > s.startM + tol)) return;
  const e = nearestEvent(t, s, target, tol, notStart);
  if (!e) return;
  s.endM = e.xM;
  s.endEventId = e.id;
  s.endHow = 'receive-matched';
  s.lengthM = s.endM - s.startM;
  addStep(steps, `${s.label}: far end of the fiber (receive cable found)`, s.endM, 'm', `trace end ${fm(s.traceEndM)} - the other shot's launch cable ${fm(otherLaunchM)} = ${fm(target)}; event ${e.id} at ${fm(e.xM)} is there, taken as the far-end connector (the other shot's launch box stayed at this end as the receive cable)`);
}

/**
 * Match the events of trace b to trace a. `direction` says how the shots were taken: 'same' (same end,
 * e.g. baseline vs current, or two wavelengths) or 'opposite' (a from A toward B, b from B toward A).
 */
export function alignTraces(ta: AnalyzedTrace, tb: AnalyzedTrace, direction: 'same' | 'opposite', opts: AlignOptions = {}): Alignment {
  const steps: Step[] = [];
  const warnings: string[] = [];
  const warn = (m: string) => { if (!warnings.includes(m)) warnings.push(m); };
  const names = opts.names ?? (direction === 'opposite' ? ['the A->B shot', 'the B->A shot'] : ['trace A', 'trace B']);
  const a = shotInfo(ta, names[0]);
  const b = shotInfo(tb, names[1]);
  const same = sameLambda(a.wavelengthNm, b.wavelengthNm);

  // ── distance scale: the same fiber at the same wavelength has one group index; convert b to a's IOR
  let scale = 1;
  if (same && Math.abs(a.ior - b.ior) > 5e-5) {
    scale = b.ior / a.ior;
    warn(`The IOR set on the unit differs (${a.ior.toFixed(4)} on ${a.label}, ${b.ior.toFixed(4)} on ${b.label}); ${b.label}'s distances are converted to ${a.label}'s IOR.`);
    addStep(steps, 'IOR conversion factor', scale, '', `display distance = optical path / IOR, so x in ${a.label}'s frame = x x ${b.ior.toFixed(4)} / ${a.ior.toFixed(4)}`);
  } else if (!same && Math.abs(a.ior - b.ior) > 5e-5) {
    addStep(steps, 'IOR conversion factor', 1, '', `different wavelengths (${a.wavelengthNm} and ${b.wavelengthNm} nm): each IOR is taken as that wavelength's group index, so display distances already agree; not converted`);
  }
  const tol = tolerance(a, b, opts.tolM, same ? DEFAULTS.relTolSameLambda.value : DEFAULTS.relTolDiffLambda.value);
  addStep(steps, 'Matching tolerance', tol.baseM, 'm', tol.note);

  for (const s of [a, b]) {
    addStep(steps, `${s.label}: fiber start`, s.startM, 'm', s.startHow === 'labeled' ? `labeled launch cable end (${s.startEventId})` : s.startHow === 'detected' ? `detected launch cable end${s.startEventId ? ` (${s.startEventId})` : ''}` : 'no launch cable: the front panel');
  }
  // ── receive cables (opposite directions: the other shot's launch box stayed at this end)
  applyReceive(ta, a, opts.receiveM?.a, direction === 'opposite' ? b.startM * scale : 0, tol.baseM, steps);
  applyReceive(tb, b, opts.receiveM?.b, direction === 'opposite' ? a.startM / scale : 0, tol.baseM, steps);
  for (const s of [a, b]) {
    if (s.endHow === 'trace-end' || s.endHow === 'labeled') addStep(steps, `${s.label}: far end of the fiber`, s.endM, 'm', s.endHow === 'labeled' ? `labeled far end (${s.endEventId})` : `end of the trace${direction === 'opposite' ? ' (no receive cable found)' : ''}`);
    else if (s.endHow === 'none') addStep(steps, `${s.label}: far end of the fiber`, null, 'm', 'the trace has no end (out of range or dynamic range)');
  }

  // ── checks on the pair (file text is compared, never quoted)
  const rel = locationsRelation(a, b);
  if (direction === 'opposite' && rel === 'same') warn(`Both files name the same A and B locations: the two shots may be from the same end. A bidirectional average needs one shot from each end.`);
  if (direction === 'same' && rel === 'swapped') warn(`The two files name opposite ends (A and B swapped): these look like shots from opposite ends; compare them as a bidirectional pair instead.`);
  const differ = idsDiffer(a, b);
  if (differ.length) warn(`The ${differ.join(' and ')} in the two files differ: check that both traces are of the same fiber.`);

  const A = fiberEvents(ta, a, tol.baseM);
  const B = fiberEvents(tb, b, tol.baseM);

  // ── initial map
  let map: LinearMap;
  let mapped = true;
  let length: Alignment['length'];
  if (direction === 'same') {
    const cLaunch = a.startM - scale * b.startM;
    map = { k: scale, c: cLaunch };
    addStep(steps, 'Initial shift (launch difference)', cLaunch, 'm', `x in ${a.label} = ${scale === 1 ? '' : `${scale.toFixed(6)} x `}x in ${b.label} + (${fm(a.startM)} - ${scale === 1 ? '' : `${scale.toFixed(6)} x `}${fm(b.startM)})`);
    if ((a.startHow === 'none') !== (b.startHow === 'none') && Math.abs(cLaunch) > tol.baseM) {
      // one launch detected, the other not: either the other shot had none (shift = launch length) or
      // its launch was missed (shift about 0); keep the one more events agree with
      const count = (c: number) => matchPoints(A.map((e) => ({ x: e.xM, e })), B.map((e) => ({ x: scale * e.xM + c, e })), tol.at).length;
      const nL = count(cLaunch), n0 = count(0);
      if (n0 > nL) {
        map = { k: scale, c: 0 };
        addStep(steps, 'Initial shift (no launch difference)', 0, 'm', `only one shot has a detected launch: ${n0} events line up with no shift against ${nL} with the launch difference, so the other shot's launch cable is taken as undetected`);
      }
      warn(`Only one of the two shots has a detected launch cable (${a.startHow === 'none' ? b.label : a.label}); the alignment ${map.c === 0 ? 'assumes the other one was not detected' : 'assumes the other shot had none'}. Label the launch cable end on both to be sure.`);
    } else if (a.startHow !== 'none' && Math.abs(cLaunch) > tol.baseM) warn(`The launch cables differ by ${fm(Math.abs(cLaunch))} (${fm(a.startM)} on ${a.label}, ${fm(scale * b.startM)} on ${b.label}); positions are aligned on each shot's fiber start.`);
  } else {
    const La = a.lengthM;
    const Lb = b.lengthM !== null ? b.lengthM * scale : null;
    let L0 = La !== null && Lb !== null ? (La + Lb) / 2 : La ?? Lb;
    if (La !== null) addStep(steps, 'Fiber length from A', La, 'm', `${fm(a.endM!)} - ${fm(a.startM)}`);
    if (Lb !== null) addStep(steps, 'Fiber length from B', Lb, 'm', `${fm(b.endM!)} - ${fm(b.startM)}${scale !== 1 ? ` (x ${scale.toFixed(6)} IOR conversion)` : ''}`);
    let diff: number | null = null, tolL: number | null = null, agree: boolean | null = null;
    if (La !== null && Lb !== null) {
      diff = La - Lb;
      tolL = tol.at(L0!);
      agree = Math.abs(diff) <= tolL;
      addStep(steps, 'Length difference between the two ends', diff, 'm', `${fm(La)} - ${fm(Lb)}; tolerance ${f1(tolL)} m: ${agree ? 'they agree' : 'they do not agree'}`);
      if (!agree) warn(`The fiber length from A (${fm(La)}) and from B (${fm(Lb)}) differ by ${fm(Math.abs(diff))}, more than the ${f1(tolL)} m tolerance: a launch or receive cable not accounted for, a wrong end marker, or not the same fiber. Label the launch cable end and the far-end connector on each trace, or pass the receive cable lengths.`);
      addStep(steps, 'Fiber length used for the mapping', L0, 'm', `(${fm(La)} + ${fm(Lb)}) / 2`);
    } else if (L0 !== null) {
      warn(`Only ${La !== null ? a.label : b.label} has a far end: the fiber length comes from one end only and cannot be checked.`);
      addStep(steps, 'Fiber length used for the mapping', L0, 'm', `from ${La !== null ? a.label : b.label} only`);
    } else {
      mapped = false;
      L0 = 0;
      warn('Neither trace has a far end, so the B->A positions cannot be mapped onto the A->B trace.');
    }
    map = { k: -scale, c: a.startM + (L0 as number) + scale * b.startM };
    if (mapped) addStep(steps, 'Mapping B->A to A->B', null, '', `x_AB = ${fm(a.startM)} + L - ${scale === 1 ? '' : `${scale.toFixed(6)} x `}(x_BA - ${fm(b.startM)}), L = ${fm(L0 as number)}`);
    length = { fromAM: La, fromBM: Lb, differenceM: diff, toleranceM: tolL, agree, initialM: mapped ? (L0 as number) : null, usedM: mapped ? (L0 as number) : null };
  }

  // ── small shift from the events themselves (densest group of pair residuals within the search window)
  let shiftM = 0;
  let shiftPairs = 0;
  if (mapped && A.length && B.length) {
    const maxShift = opts.maxShiftM !== undefined && opts.maxShiftM >= 0 ? opts.maxShiftM : Math.max(3 * tol.baseM, DEFAULTS.maxShiftMinM.value);
    const w = tol.baseM / 2;
    const rs: number[] = [];
    const bx = B.map((e) => map.k * e.xM + map.c).sort((p, q) => p - q);
    for (const ea of A) {
      let lo = 0, hi = bx.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (bx[mid] < ea.xM - maxShift) lo = mid + 1; else hi = mid; }
      for (let k = lo; k < bx.length && bx[k] <= ea.xM + maxShift; k++) rs.push(ea.xM - bx[k]);
    }
    rs.sort((p, q) => p - q);
    // densest window of width 2w (two pointers); ties go to the smaller |shift|
    const countNear = (r0: number) => { let n = 0; for (const r of rs) if (Math.abs(r - r0) <= w) n++; return n; };
    let best = 0, bestN = countNear(0);
    for (let i = 0, lo = 0, hi = 0; i < rs.length; i++) {
      while (rs[lo] < rs[i] - w) lo++;
      if (hi < i) hi = i;
      while (hi + 1 < rs.length && rs[hi + 1] <= rs[i] + w) hi++;
      const n = hi - lo + 1;
      if (n > bestN || (n === bestN && Math.abs(rs[i]) < Math.abs(best))) { best = rs[i]; bestN = n; }
    }
    if (bestN >= 2) {
      shiftM = median(rs.filter((r) => Math.abs(r - best) <= w));
      shiftPairs = bestN;
      map = { k: map.k, c: map.c + shiftM };
      addStep(steps, 'Shift found from the events', shiftM, 'm', `median residual of the ${bestN} event pairs that agree within ${f1(w)} m (searched +/- ${f1(maxShift)} m)`);
      if (direction === 'opposite' && length) {
        length.usedM = (length.initialM as number) + shiftM;
        addStep(steps, 'Fiber length after the event shift', length.usedM, 'm', `${fm(length.initialM as number)} ${shiftM >= 0 ? '+' : '-'} ${f2(Math.abs(shiftM))} m`);
      }
      if (Math.abs(shiftM) > tol.baseM) {
        warn(direction === 'same'
          ? `The two shots are offset by ${fm(shiftM)} beyond the launch difference (more than the ${f1(tol.baseM)} m tolerance): a different jumper or launch cable, or a user offset set on one unit. Positions are aligned on the events.`
          : `The events line up only after moving the mapping by ${fm(shiftM)}: the far end or the fiber start on one trace is off by about that much.`);
      }
    }
  }

  // ── final one-to-one match
  const Pa = A.map((e) => ({ x: e.xM, e }));
  const Pb = B.map((e) => ({ x: map.k * e.xM + map.c, e }));
  const m = mapped ? matchPoints(Pa, Pb, tol.at) : [];
  const pairs: AlignedPair[] = [];
  const ua = new Set<number>(), ub = new Set<number>();
  for (const p of m) {
    ua.add(p.i); ub.add(p.j);
    pairs.push({ a: Pa[p.i].e, b: Pb[p.j].e, xM: Pa[p.i].x, bMappedM: Pb[p.j].x, deltaM: Pa[p.i].x - Pb[p.j].x });
  }
  Pa.forEach((p, i) => { if (!ua.has(i)) pairs.push({ a: p.e, b: null, xM: p.x, bMappedM: null, deltaM: null }); });
  Pb.forEach((p, j) => { if (!ub.has(j)) pairs.push({ a: null, b: p.e, xM: mapped ? p.x : NaN, bMappedM: mapped ? p.x : null, deltaM: null }); });
  pairs.sort((p, q) => (Number.isFinite(p.xM) ? p.xM : Infinity) - (Number.isFinite(q.xM) ? q.xM : Infinity) || (p.a ? 0 : 1) - (q.a ? 0 : 1));
  const rms = m.length ? Math.sqrt(m.reduce((s, p) => s + (Pa[p.i].x - Pb[p.j].x) ** 2, 0) / m.length) : null;
  addStep(steps, 'Events matched', m.length, '', `${m.length} matched, ${A.length - m.length} only on ${a.label}, ${B.length - m.length} only on ${b.label}${rms !== null ? `; rms position difference ${f2(rms)} m` : ''}`);

  return {
    direction, a, b, mapped, map, scale, shiftM, shiftPairs,
    tolerance: { baseM: tol.baseM, rel: tol.rel, note: tol.note },
    ...(length ? { length } : {}),
    pairs, matched: m.length, onlyA: A.length - m.length, onlyB: B.length - m.length,
    warnings, steps,
  };
}

/** Matching tolerance at distance x for an alignment. */
export const tolAt = (al: Alignment, x: number) => al.tolerance.baseM + al.tolerance.rel * Math.abs(x);

/** Alignment without the full events (ids and positions only), for results. */
export function alignSummary(al: Alignment) {
  return {
    direction: al.direction, mapped: al.mapped, map: al.map, scale: al.scale, shiftM: al.shiftM, shiftPairs: al.shiftPairs,
    tolerance: al.tolerance, ...(al.length ? { length: al.length } : {}),
    a: al.a, b: al.b, matched: al.matched, onlyA: al.onlyA, onlyB: al.onlyB,
    pairs: al.pairs.map((p) => ({ aId: p.a?.id ?? null, bId: p.b?.id ?? null, xM: p.xM, bMappedM: p.bMappedM, deltaM: p.deltaM })),
  };
}
