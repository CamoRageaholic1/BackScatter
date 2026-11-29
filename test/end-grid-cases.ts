/**
 * The end-of-fiber grid: every way the end of the light and the OTDR's end marker can disagree, with the
 * outcome class the product must give. Used by test/end-grid.test.ts (the regression test for the end
 * rule) and handy as a probe. Simulated shots (the Backscatter engine) and hand-built samples only: no
 * plant data.
 *
 * Outcome classes:
 *   break    the answer is a break (outcome 'break', FAIL), at the break
 *   reaches  the fiber reaches its expected length (never a break)
 *   cannot   one trace cannot tell: not a break, does not reach, and never PASS
 */
import { BSEngine } from '../src/engine.js';
import type { TraceEvent } from '../src/contract.js';
import { writeSor } from '../src/sor/write.js';
import { parseSor } from '../src/sor/parse.js';
import { analyzeTrace, traceToSor } from '../src/trace/analyze.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export type OutcomeClass = 'break' | 'reaches' | 'cannot';

export interface GridCase {
  name: string;
  bytes: () => Uint8Array;
  /** expected far end, display m from the OTDR front panel (the launch cable, if any, included) */
  expectedEndM: number;
  must: OutcomeClass;
  /** for 'break': where the answer must point (display m), and how far off it may be */
  atM?: number;
  tolM?: number;
  /** a cell whose right answer is a judgment call: listed in the report for the owner */
  unsure?: string;
  /** either class is right, by whether the trace shows the light there (an angled far end past a splitter) */
  mustEither?: OutcomeClass[];
  /** a break answer off the position is right when its stated range covers the break, widened, with the warning and lower confidence */
  honestRange?: boolean;
  /** cannot tell is right when a strong reflection's receiver tail hides the expected end (checked against the trace's endTail) */
  hiddenCannotOk?: boolean;
  /** a break inside the records allowance of the expected length may read as reaching (the product cannot tell it from records error) */
  recordsReachOk?: boolean;
  /**
   * A fixture artifact, not a product allowance (accepted in review 5): hand-built samples drop from
   * backscatter to noise in one sample, with no pulse-shaped fall, so the
   * analysis (which expects the fall) places such an end up to about 1.5 pulse widths early: the stated
   * range is checked against the break with that much slack. Simulated shots get none.
   */
  rangeSlackM?: number;
}

const LAMBDA = 1550;
const N_FIBER = BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, LAMBDA);
const wOf = (pulseNs: number) => BSEngine.pulseWidthM(pulseNs, N_FIBER);

type Ev = { xM: number; type: TraceEvent['type']; lossDb: number | null; reflDb: number | null };
export function sim(elements: any[], pulseNs: number, rangeM: number, table: (d: (m: number) => number) => Ev[], seed = 3): Uint8Array {
  const res = BSEngine.simulate({ elements }, { lambda: LAMBDA, pulseNs, rangeM, avgSec: 30, seed });
  res.timestamp = 1700000000;
  const d = (m: number) => (m * N_FIBER) / res.settings.ior;
  const evs: TraceEvent[] = table(d).map((e, i) => ({ id: 'e' + i, source: 'sor', index: i, xM: e.xM, type: e.type, lossDb: e.lossDb, reflDb: e.reflDb, saturated: false, attBeforeDbPerKm: null, flags: [] }));
  return traceToSor(res, evs);
}
const front: Ev = { xM: 0, type: 'front', lossDb: null, reflDb: -50 };
const endAt = (xM: number, reflDb: number | null): Ev => ({ xM, type: 'end', lossDb: null, reflDb });
const plainAt = (xM: number, reflDb: number | null): Ev => ({ xM, type: reflDb !== null ? 'reflective' : 'nonreflective', lossDb: reflDb !== null ? null : 0, reflDb });
const splitLoss = (n: number) => 10 * Math.log10(n) + 1;

export const BREAK_REFL: Record<string, number | null> = { strong: -14.7, medium: -35, weak: -50, nonreflective: null };
export const MARKERS = ['at', 'little-past', 'far-past', 'little-before', 'absent', 'absent-listed'] as const;
export type Marker = (typeof MARKERS)[number];

function geometry(pulseNs: number) {
  if (pulseNs >= 10000) return { B: 12000, L: 27000, range: 40000 };
  return { B: 4000, L: 9000, range: pulseNs <= 30 ? 12000 : 20000 };
}

/** A fiber broken at B (fiber m), records say L; between: what lies before the break; marker: the table's end. */
function breakCase(refl: string, pulseNs: number, marker: Marker, between: 'nothing' | 'splitter-8' | 'splitter-128' | 'noise-event' | 'ghost'): GridCase {
  const { B, L, range } = geometry(pulseNs);
  const W = wOf(pulseNs);
  const r = BREAK_REFL[refl];
  const brk = { t: 'break', refl: r };
  const els: any[] = between === 'splitter-8' || between === 'splitter-128'
    ? [{ t: 'fiber', len: B / 2 }, { t: 'splitter', ratio: between === 'splitter-8' ? 8 : 128 }, { t: 'fiber', len: B / 2 }, brk]
    : between === 'ghost'
      ? [{ t: 'fiber', len: B / 2 }, { t: 'connector', loss: 0.3, refl: -25 }, { t: 'fiber', len: B / 2 }, brk] // echo of the connector at 2 x B/2 = B
      : [{ t: 'fiber', len: B }, brk];
  const near = 0.5 * Math.max(4 * W, 50);
  const markAt = (d: (m: number) => number) => (marker === 'at' ? d(B) : marker === 'little-past' ? d(B) + near : marker === 'far-past' ? d(L) : marker === 'little-before' ? d(B) - Math.max(4 * W, 100) : null);
  const table = (d: (m: number) => number): Ev[] => {
    const t: Ev[] = [front];
    if (between === 'splitter-8' || between === 'splitter-128') t.push({ xM: d(B / 2), type: 'splitter', lossDb: splitLoss(between === 'splitter-8' ? 8 : 128), reflDb: null });
    if (between === 'ghost') t.push({ xM: d(B / 2), type: 'reflective', lossDb: 0.3, reflDb: -25 });
    if (marker === 'absent-listed') t.push(plainAt(d(B), r));
    if (between === 'noise-event') t.push({ xM: d((B + L) / 2), type: 'reflective', lossDb: 0, reflDb: -50 });
    const m = markAt(d);
    if (m !== null) t.push(endAt(m, marker === 'far-past' ? -30 : r));
    return t;
  };
  return {
    name: `break ${refl}, ${pulseNs} ns, marker ${marker}, ${between}`,
    bytes: () => sim(els, pulseNs, range, table),
    expectedEndM: L,
    must: 'break',
    // a marker before the break still points the crew at the break, where the light ends
    atM: B,
    // (a marker a little past the break, inside the end tolerance, is the same end: the answer may sit at it)
    tolM: Math.max(1.5 * W, 50) + (marker === 'little-past' ? near : 0),
  };
}

/** Breaks: reflectance x pulse x marker, nothing between; then what lies between, at two pulses and two markers. */
export function breakGrid(): GridCase[] {
  const out: GridCase[] = [];
  for (const refl of Object.keys(BREAK_REFL)) for (const pulseNs of [10, 100, 1000, 10000]) for (const m of MARKERS) out.push(breakCase(refl, pulseNs, m, 'nothing'));
  for (const refl of Object.keys(BREAK_REFL)) for (const pulseNs of [100, 1000]) for (const between of ['splitter-8', 'splitter-128', 'noise-event', 'ghost'] as const) for (const m of ['at', 'far-past'] as const) {
    const c = breakCase(refl, pulseNs, m, between);
    // At 1 us the backscatter past a 1:128 splitter stands only 3 to 4 dB over the noise: a weak end with no
    // reflection is not placed well enough to call a break 5 km before the table's end.
    if (between === 'splitter-128' && pulseNs === 1000 && m === 'far-past' && (refl === 'weak' || refl === 'nonreflective')) {
      c.must = 'cannot';
      c.unsure = 'a weak end (3 to 4 dB of backscatter past a 1:128 splitter) with no reflection, the table end 5 km on: cannot tell rather than break';
    }
    // At 100 ns the backscatter past a 1:128 splitter is under the noise (at 1 us it is not, and the break shows).
    if (between === 'splitter-128' && pulseNs === 100) {
      if (refl === 'weak' || refl === 'nonreflective') { c.must = 'cannot'; c.unsure = 'a break the trace cannot see (past a 1:128 splitter, no visible reflection): cannot tell rather than break'; }
      else if (m === 'far-past') { c.must = 'cannot'; c.unsure = 'the break reflection shows past a 1:128 splitter the OTDR measured, but nothing else does: a reflective break, or a connector before an angled far end the shot cannot see'; }
    }
    out.push(c);
  }
  return out;
}

/** Healthy fibers that reach the expected length. */
export function healthyGrid(): GridCase[] {
  const out: GridCase[] = [];
  const healthy = (name: string, els: any[], pulseNs: number, range: number, endFiberM: number, table: (d: (m: number) => number) => Ev[], must: OutcomeClass, launchM = 0, unsure?: string): GridCase => ({
    name: 'healthy ' + name, bytes: () => sim(els, pulseNs, range, table), expectedEndM: endFiberM + launchM, must, ...(unsure ? { unsure } : {}),
  });
  for (const pulseNs of [100, 1000]) {
    const L = 9000;
    out.push(healthy(`plain, ${pulseNs} ns`, [{ t: 'fiber', len: L }, { t: 'end', refl: -14.7 }], pulseNs, 20000, L, (d) => [front, endAt(d(L), -14.7)], 'reaches'));
    out.push(healthy(`plain, no end flag, ${pulseNs} ns`, [{ t: 'fiber', len: L }, { t: 'end', refl: -14.7 }], pulseNs, 20000, L, () => [front], 'reaches'));
    out.push(healthy(`APC far end, ${pulseNs} ns`, [{ t: 'fiber', len: L }, { t: 'end', refl: -60 }], pulseNs, 20000, L, (d) => [front, endAt(d(L), -60)], 'reaches'));
    for (const n of [8, 32, 128]) {
      out.push(healthy(`behind a 1:${n} splitter, ${pulseNs} ns`, [{ t: 'fiber', len: 5000 }, { t: 'splitter', ratio: n }, { t: 'fiber', len: 4000 }, { t: 'end', refl: -14.7 }], pulseNs, 20000, L,
        (d) => [front, { xM: d(5000), type: 'splitter', lossDb: splitLoss(n), reflDb: null }, endAt(d(L), -14.7)], 'reaches'));
    }
    out.push(healthy(`APC far end behind a 1:64 splitter, ${pulseNs} ns`, [{ t: 'fiber', len: 5000 }, { t: 'splitter', ratio: 64 }, { t: 'fiber', len: 4000 }, { t: 'end', refl: -60 }], pulseNs, 20000, L,
      (d) => [front, { xM: d(5000), type: 'splitter', lossDb: splitLoss(64), reflDb: null }, endAt(d(L), -60)], pulseNs === 100 ? 'cannot' : 'reaches'));
    const lb = [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.2, refl: -45 }, { t: 'fiber', len: 7000 }, { t: 'end', refl: -14.7 }];
    out.push(healthy(`with a 1 km launch cable, ${pulseNs} ns`, lb, pulseNs, 20000, 7000, (d) => [front, { xM: d(1000), type: 'reflective', lossDb: 0.2, reflDb: -45 }, endAt(d(8000), -14.7)], 'reaches', 1000));
  }
  // no end flag in the table, the splitter listed with its loss (review 4): an open far end shows as a
  // reflection out of the noise, so the fiber reaches; an angled one past a big splitter cannot be seen
  for (const n of [8, 32, 64, 128]) for (const pulseNs of [10, 30, 100]) for (const endRefl of [-14.7, -60]) {
    const r = pulseNs <= 30 ? 12000 : 20000;
    const els = [{ t: 'fiber', len: 5000 }, { t: 'splitter', ratio: n }, { t: 'fiber', len: 4000 }, { t: 'end', refl: endRefl }];
    const name = `behind a 1:${n} splitter, no end flag, ${endRefl === -60 ? 'angled' : 'open'} far end, ${pulseNs} ns`;
    // an angled far end is seen only when the backscatter past the splitter is (cells settled by the sim's own levels below)
    out.push({ ...healthy(name, els, pulseNs, r, 9000, (d) => [front, { xM: d(5000), type: 'splitter', lossDb: splitLoss(n), reflDb: null }], endRefl === -60 ? 'cannot' : 'reaches'), ...(endRefl === -60 ? { mustEither: ['reaches', 'cannot'] as OutcomeClass[] } : {}) });
  }
  for (const len of [30, 300]) {
    out.push(healthy(`short jumper ${len} m, 10 ns`, [{ t: 'fiber', len }, { t: 'end', refl: -14.7 }], 10, 2000, len, (d) => [front, endAt(d(len), -14.7)], 'reaches'));
  }
  // a fiber longer than the shot's backscatter reaches: it fades into the noise at about 46 km. The open far
  // end at 60 km still stands 24 dB out of the noise, which shows the light gets there; an angled one does not.
  out.push(healthy('60 km at 10 ns, fades at about 46 km, the far-end reflection at 60 km shows', [{ t: 'fiber', len: 60000 }, { t: 'end', refl: -14.7 }], 10, 70000, 60000, (d) => [front, endAt(d(60000), -14.7)], 'reaches'));
  out.push(healthy('60 km at 10 ns, fades at about 46 km, angled far end at 60 km', [{ t: 'fiber', len: 60000 }, { t: 'end', refl: -60 }], 10, 70000, 60000, (d) => [front, endAt(d(60000), -60)], 'cannot'));
  return out;
}

// ── hand-built samples (the reviewers' cases)

let seed = 1;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, rnd()))) * Math.cos(2 * Math.PI * rnd());
export interface Hand { lightEndM: number; markerM: number | null; pulseNs?: number; dx?: number; n?: number; listAtLight?: boolean; listLossAtLight?: number; extra?: number[]; endSpikeDb?: number; raiseBetweenDb?: number; clipDb?: number; fade?: boolean }
/** 0.2 dB/km backscatter from -5 dB to lightEndM, then noise around -45 dB (or a fade into it), and the table given. */
export function handSor(o: Hand): Uint8Array {
  seed = 1;
  const dx = o.dx ?? 0.5, n = o.n ?? 40000, y = new Float32Array(n);
  const W = (o.pulseNs ?? 100) * 0.102;
  for (let i = 0; i < n; i++) {
    const x = i * dx;
    let v: number;
    if (o.fade) { const bs = -38 - 0.5 * x / 1000; v = 5 * Math.log10(10 ** (bs / 5) + 10 ** ((-45 + gauss()) / 5)); }
    else v = x <= o.lightEndM ? -5 - 0.2 * x / 1000 + 0.01 * gauss() : -45 + gauss();
    if (!o.fade && x > o.lightEndM && o.raiseBetweenDb && o.markerM !== null && x < o.markerM) v += o.raiseBetweenDb;
    if (o.endSpikeDb !== undefined && o.markerM !== null && x >= o.markerM && x < o.markerM + W) v = -45 + o.endSpikeDb + 0.3 * gauss();
    if (o.clipDb !== undefined && x > o.lightEndM) v = Math.max(o.clipDb, v);
    y[i] = v;
  }
  for (let i = 0; i < 5; i++) y[i] = 0;
  const refl = (distanceM: number, isEnd: boolean, reflectanceDb: number | null = -30, spliceLossDb = 0) => ({ distanceM, spliceLossDb, reflectanceDb, slopeDbPerKm: 0.2, isEnd, kind: reflectanceDb === null ? 'nonreflective' as const : 'reflective' as const });
  const events = [refl(0, false, -40)];
  if (o.listAtLight) events.push(refl(o.lightEndM, false));
  if (o.listLossAtLight !== undefined) events.push(refl(o.lightEndM, false, null, o.listLossAtLight));
  for (const x of o.extra ?? []) events.push(refl(x, false, -50));
  if (o.markerM !== null) events.push(refl(o.markerM, true, o.fade ? null : -30));
  events.sort((a, b) => a.distanceM - b.distanceM);
  return writeSor({
    general: { cableId: 'TEST', fiberId: '1', comment: 'hand-built' },
    wavelengthNm: 1550, pulseNs: o.pulseNs ?? 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, averagingTimeS: 30, timestamp: 1700000000, spacingM: dx, samplesDb: y,
    events, eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: o.markerM ?? o.lightEndM },
  });
}

/** Every case named in the three reviews, by name. */
export function namedCases(): GridCase[] {
  const W = wOf(100);
  const out: GridCase[] = [];
  const brk = (name: string, bytes: () => Uint8Array, expectedEndM: number, atM: number, tolM = Math.max(1.5 * W, 50), unsure?: string): GridCase => ({ name, bytes, expectedEndM, must: 'break', atM, tolM, ...(unsure ? { unsure } : {}) });
  const withSlack = (c: GridCase, pulseNs = 100): GridCase => ({ ...c, rangeSlackM: 1.5 * wOf(pulseNs) });
  /** a hand-built break (see rangeSlackM) */
  const handBrk = (name: string, bytes: () => Uint8Array, expectedEndM: number, atM: number, pulseNs = 100): GridCase => ({ ...brk(name, bytes, expectedEndM, atM, Math.max(1.5 * wOf(pulseNs), 50)), rangeSlackM: 1.5 * wOf(pulseNs) });
  const ghostLink = (connM: number, breakM: number, refl: number) => [{ t: 'fiber', len: connM }, { t: 'connector', loss: 0.3, refl }, { t: 'fiber', len: breakM - connM }, { t: 'end', refl: -14.7 }];
  // round 1 (the lead and the first sweep)
  for (const seedN of [5, 9]) out.push(brk(`lead: -35 dB connector at 2.5 km, break at 5 km (2 x 2.5 km), seed ${seedN}`, () => sim(ghostLink(2500, 5000, -35), 100, 20000, (d) => [front, { xM: d(2500), type: 'reflective', lossDb: 0.3, reflDb: -35 }, endAt(d(5000), -14.7)], seedN), 10000, 5000));
  out.push(brk('lead: control, break at 5.3 km', () => sim(ghostLink(2500, 5300, -35), 100, 20000, (d) => [front, { xM: d(2500), type: 'reflective', lossDb: 0.3, reflDb: -35 }, endAt(d(5300), -14.7)], 5), 10000, 5300));
  out.push(brk('lead: control, -55 dB connector', () => sim(ghostLink(2500, 5000, -55), 100, 20000, (d) => [front, { xM: d(2500), type: 'reflective', lossDb: 0.3, reflDb: -55 }, endAt(d(5000), -14.7)], 5), 10000, 5000));
  out.push(handBrk('sweep: light ends at 5 km, the table end at 10 km (P3)', () => handSor({ lightEndM: 5000, markerM: 10000 }), 10000, 5000));
  // round 2
  out.push({ name: 'review 2: a hand-built far-end reflection 8 dB over the noise at the marker', bytes: () => handSor({ lightEndM: 5000, markerM: 10000, endSpikeDb: 8 }), expectedEndM: 10000, must: 'reaches' });
  out.push(handBrk('review 2: no end flag, the break listed as a plain reflection', () => handSor({ lightEndM: 5000, markerM: null, listAtLight: true }), 10000, 5000));
  out.push(handBrk('review 2: 1 us, light ends at 9.2 km, marker at 10 km', () => handSor({ lightEndM: 9200, markerM: 10000, pulseNs: 1000, dx: 2, n: 15000 }), 10000, 9200, 1000));
  out.push(handBrk('review 2: 10 us, light ends at 32 km, marker at 40 km', () => handSor({ lightEndM: 32000, markerM: 40000, pulseNs: 10000, dx: 4, n: 20000 }), 40000, 32000, 10000));
  out.push(handBrk('review 2: a table reflection at 7 km in the noise between', () => handSor({ lightEndM: 5000, markerM: 10000, extra: [7000] }), 10000, 5000));
  out.push(withSlack(brk('review 2: noise 2 dB higher between the ends', () => handSor({ lightEndM: 5000, markerM: 10000, raiseBetweenDb: 2 }), 10000, 5000, Math.max(1.5 * W, 50),
    'a 38 dB cliff, then 5 km 2 dB over the later noise, no reflection or step at the marker: read as a break (FAIL); the reviewer preferred cannot tell. Neither says PASS')));
  out.push(handBrk('review 2: noise clipped flat after the light', () => handSor({ lightEndM: 5000, markerM: 10000, clipDb: -45.5 }), 10000, 5000));
  out.push(handBrk('review 2: the light with no loss at its end, marker far past (a re-saved file)', () => handSor({ lightEndM: 5000, markerM: 10000, listAtLight: true }), 10000, 5000));
  out.push({ name: 'review 2: a loss listed where the light ends, marker far past', bytes: () => handSor({ lightEndM: 5000, markerM: 10000, listLossAtLight: 18 }), expectedEndM: 10000, must: 'cannot' });
  out.push({ name: 'review 2 note: a marker 500 m before the real end of a healthy fiber', bytes: () => handSor({ lightEndM: 10000, markerM: 9500 }), expectedEndM: 10000, must: 'reaches' });
  out.push({ name: 'review 2 note: a trace that fades into the noise at the OTDR\'s marker', bytes: () => handSor({ lightEndM: 0, markerM: 10530, fade: true }), expectedEndM: 20000, must: 'cannot' });
  // round 3
  for (const pulseNs of [10, 30, 300, 3000]) {
    out.push(brk(`review 3: -14.7 dB break at 4 km, table end at 9 km, ${pulseNs} ns`, () => sim([{ t: 'fiber', len: 4000 }, { t: 'break', refl: -14.7 }], pulseNs, pulseNs <= 30 ? 12000 : 20000, (d) => [front, endAt(d(9000), -30)]), 9000, 4000, Math.max(1.5 * wOf(pulseNs), 50)));
  }
  for (const endRefl of [-14.7, -60]) {
    out.push({
      // (an open far end stands 24 dB out of the noise at 60 km: the light is shown to reach it; an angled one is not seen)
      name: `review 3: 60 km at 10 ns, fades at about 45 km, no end flag, last table event at the fade, ${endRefl === -60 ? 'angled' : 'open'} far end`,
      bytes: () => {
        // first find where this shot's light fades (the engine's end), then list a table event there
        const els = [{ t: 'fiber', len: 60000 }, { t: 'end', refl: endRefl }];
        const t = analyzeTrace(parseSor(sim(els, 10, 70000, () => [front])));
        const fadeM = t.engineEvents.find((e) => e.type === 'end')!.xM;
        return sim(els, 10, 70000, () => [front, plainAt(fadeM, null)]);
      },
      expectedEndM: 60000, must: endRefl === -60 ? 'cannot' : 'reaches',
    });
  }
  out.push(brk('review 3: no end flag, a break at 500 m taken as the launch cable end', () => sim([{ t: 'fiber', len: 500 }, { t: 'break', refl: -14.7 }], 100, 20000, (d) => [front, plainAt(d(500), -14.7)]), 9000, 500));
  // review 5: the answer must not contradict its own numbers
  out.push({
    name: 'review 5: break at 30 km, expected 33 km, 10 us (a 3 km shortfall inside the 4.1 km the pulse cannot resolve)',
    bytes: () => sim([{ t: 'fiber', len: 30000 }, { t: 'break', refl: -35 }], 10000, 66000, (d) => [front, endAt(d(30000), -35)]),
    expectedEndM: 33000, must: 'cannot',
  });
  out.push(handBrk('review 3: the marker within 20 m of the end of the record', () => handSor({ lightEndM: 5000, markerM: 19990 }), 20000, 5000));
  return out;
}

/**
 * Long pulses against a short shortfall (review 5): the light ends s short of the expected length, with the
 * table's end at the break or at the expected length. Inside the shot's +/- (one pulse width) the fiber
 * reaches; past it but inside what the pulse cannot resolve (4 pulse widths) one trace cannot tell; past
 * that it is a break.
 */
export function pulseGrid(): GridCase[] {
  const out: GridCase[] = [];
  for (const [pulseNs, L] of [[1000, 9000], [10000, 30000], [20000, 60000]] as const) {
    const W = wOf(pulseNs);
    for (const k of [0.5, 2, 3.5, 6]) for (const marker of ['at the break', 'at the expected length'] as const) {
      const B = Math.round(L - k * W);
      const must: OutcomeClass = k <= 1 ? 'reaches' : k <= 4 ? 'cannot' : 'break';
      out.push({
        name: `pulse ${pulseNs} ns: light ends ${k} W (${Math.round(k * W)} m) short of ${L} m, marker ${marker}`,
        bytes: () => sim([{ t: 'fiber', len: B }, { t: 'break', refl: -35 }], pulseNs, 2 * L, (d) => [front, endAt(marker === 'at the break' ? d(B) : d(L), -35)]),
        expectedEndM: L, must, ...(must === 'break' ? { atM: B, tolM: Math.max(1.5 * W, 50) } : {}),
      });
    }
  }
  return out;
}

/**
 * The receiver tail of a strong reflection (reviews 6 and 7). Two families, every half pulse width:
 *  - breaks of -14.7 to -45 dB at 3 km, 100 ns to 3 us, the table's end 2 to 20 pulse widths past the break,
 *    the expected length at the table's end or well past it: never reaches (unless the shortfall is inside
 *    the records allowance) and never PASS; a break inside its stated range; cannot tell only where the
 *    tail hides the expected end;
 *  - healthy fibers: a lossy reflective connector (3 to 12 dB, -14.7 to -35 dB) at 3 km, then 0.5 to 20
 *    pulse widths of fiber to a far end of -14.7 to -60 dB, the table's end and the expected length at the
 *    far end: never a break; cannot tell only where the tail hides the far end.
 * The full families are 1,184 and 1,080 cells (`npm run test:end-full`, CI's end-grid job); the suite runs every eighth.
 */
export function tailFamily(stride = 1, offset = 0): GridCase[] {
  const out: GridCase[] = [];
  const B = 3000;
  let n = 0;
  for (const refl of [-14.7, -20, -30, -45]) for (const pulseNs of [100, 300, 1000, 3000]) for (let k = 2; k <= 20; k += 0.5) for (const at of ['the table end', 'well past'] as const) {
    if (n++ % stride !== offset) continue;
    const W = wOf(pulseNs), M = B + k * W, L = at === 'the table end' ? M : 3 * B + 40 * W;
    const records = Math.max(0.02 * L, 50);
    out.push({
      name: `tail: ${refl} dB break at ${B} m, ${pulseNs} ns, table end ${k} W past (${Math.round(M)} m), expected at ${at}`,
      bytes: () => sim([{ t: 'fiber', len: B }, { t: 'break', refl }], pulseNs, Math.max(20000, 2 * L), (d) => [front, endAt(d(M), refl)], 11),
      expectedEndM: L, must: 'break', atM: B, tolM: Math.max(1.5 * W, 50), honestRange: true, hiddenCannotOk: true,
      ...(L - B <= Math.max(records, W) + W / 8 ? { recordsReachOk: true } : {}), // (W / 8: the end is read to about a sample)
    });
  }
  return out;
}

export function connectorFamily(stride = 1, offset = 0): GridCase[] {
  const out: GridCase[] = [];
  const C = 3000;
  let n = 0;
  for (const loss of [3, 6, 9, 12]) for (const refl of [-14.7, -25, -35]) for (const k of [0.5, 1, 2, 3, 4, 6, 8, 12, 16, 20]) for (const far of [-14.7, -40, -60]) for (const pulseNs of [100, 300, 1000]) {
    if (n++ % stride !== offset) continue;
    const W = wOf(pulseNs), F = C + k * W;
    out.push({
      name: `connector: ${loss} dB ${refl} dB at ${C} m, ${pulseNs} ns, ${k} W (${Math.round(k * W)} m) of fiber to a ${far} dB far end`,
      bytes: () => sim([{ t: 'fiber', len: C }, { t: 'connector', loss, refl }, { t: 'fiber', len: k * W }, { t: 'end', refl: far }], pulseNs, 20000, (d) => [front, endAt(d(F), far)], 11),
      expectedEndM: F, must: 'reaches', hiddenCannotOk: true,
    });
  }
  return out;
}

/** A strong break the table marks k pulse widths further on, the expected length at the mark: never reaches past the records allowance, never PASS. */
function markedBreak(name: string, elements: any[], B: number, pulseNs: number, k: number, refl: number, seed = 11, listed: Ev[] = []): GridCase {
  const W = wOf(pulseNs), M = B + k * W, records = Math.max(0.02 * M, 50);
  return {
    name,
    bytes: () => sim(elements, pulseNs, Math.max(20000, 2 * M), (d) => [front, ...listed.map((e) => ({ ...e, xM: d(e.xM) })), endAt(d(M), refl)], seed),
    expectedEndM: M, must: 'break', atM: B, tolM: Math.max(1.5 * W, 50), honestRange: true, hiddenCannotOk: true,
    ...(M - B <= Math.max(records, W) + W / 8 ? { recordsReachOk: true } : {}), // (W / 8: the end is read to about a sample)
  };
}

const EVENTS_BEFORE: Record<string, object> = {
  'a 0.3 dB splice': { t: 'splice', loss: 0.3 },
  'a 1 dB bend': { t: 'bend', loss: 1 },
  'a 0.5 dB -45 dB connector': { t: 'connector', loss: 0.5, refl: -45 },
  'a 1:2 splitter': { t: 'splitter', ratio: 2 },
};

/**
 * Where the fiber before a strong break cannot be measured, the tail is still read (review 7, round 8):
 *  - an ordinary event (splice, bend, connector, splitter) 0.5 to 8 pulse widths before a -14.7 or -30 dB
 *    break at 3 km, 100 ns to 1 us, the table's end 4.5 to 24 pulse widths past the break and the expected
 *    length there: 1,344 cells;
 *  - a break 2 to 8 pulse widths from the OTDR port, the same pulses and table ends: 432 cells.
 * Every cell: never reaches (past the records allowance), never PASS; a break inside its stated range;
 * cannot tell only where the tail hides the expected end. The suite runs every sixth and every third; all of
 * them run with `npm run test:end-full`.
 */
export function eventBeforeFamily(stride = 1, offset = 0): GridCase[] {
  const out: GridCase[] = [];
  const B = 3000;
  let n = 0;
  for (const [what, el] of Object.entries(EVENTS_BEFORE)) for (const refl of [-14.7, -30]) for (const pulseNs of [100, 300, 1000]) for (const dW of [0.5, 1, 2, 3, 4, 6, 8]) for (const k of [4.5, 6, 8, 10, 12, 16, 20, 24]) {
    if (n++ % stride !== offset) continue;
    const W = wOf(pulseNs), at = B - dW * W;
    out.push(markedBreak(`event before: ${what} ${dW} W before a ${refl} dB break at ${B} m, ${pulseNs} ns, table end ${k} W past`,
      [{ t: 'fiber', len: at }, el, { t: 'fiber', len: B - at }, { t: 'break', refl }], B, pulseNs, k, refl));
  }
  return out;
}

export function nearPortFamily(stride = 1, offset = 0): GridCase[] {
  const out: GridCase[] = [];
  let n = 0;
  for (const refl of [-14.7, -20, -30]) for (const pulseNs of [100, 300, 1000]) for (const j of [2, 3, 4, 5, 6, 8]) for (const k of [4.5, 6, 8, 10, 12, 16, 20, 24]) {
    if (n++ % stride !== offset) continue;
    const B = j * wOf(pulseNs);
    out.push(markedBreak(`near the port: a ${refl} dB break ${j} W (${Math.round(B)} m) from the port, ${pulseNs} ns, table end ${k} W past`,
      [{ t: 'fiber', len: B }, { t: 'break', refl }], B, pulseNs, k, refl));
  }
  return out;
}

/**
 * A reflective connector shortly before a strong break (review 8): its tail runs into the break's
 * reflection, and the reading must go on to the break's own tail.
 *  - one connector (0.3 or 3 dB; -20, -30 or -45 dB) 0.5 to 6 pulse widths before a -14.7, -30 or -45 dB break
 *    at 3 km, 30 ns to 3 us, the table's end 4.5 to 24 pulse widths past: 3,240 cells;
 *  - two 0.3 dB -35 dB connectors 4 and 1.5, or 3 and 1, pulse widths before a -14.7 or -30 dB break, 100 ns to
 *    1 us: 72 cells;
 *  - at 10 and 20 us, a 0.5 dB -45 dB connector 5 pulse widths before a -14.7 dB break at 15 km: 8 cells.
 * Every cell: never reaches past the records allowance, never PASS. The suite runs every twelfth of the first
 * set and all of the others; `npm run test:end-full` runs all.
 */
export function reflectiveBeforeFamily(stride = 1, offset = 0): GridCase[] {
  const out: GridCase[] = [];
  const B = 3000, K = [4.5, 6, 8, 12, 16, 24];
  let n = 0;
  for (const cRefl of [-20, -30, -45]) for (const loss of [0.3, 3]) for (const bRefl of [-14.7, -30, -45]) for (const pulseNs of [30, 100, 300, 1000, 3000]) for (const dW of [0.5, 1, 2, 3, 4, 6]) for (const k of K) {
    if (n++ % stride !== offset) continue;
    const W = wOf(pulseNs), at = B - dW * W;
    out.push(markedBreak(`reflective before: a ${loss} dB ${cRefl} dB connector ${dW} W before a ${bRefl} dB break at ${B} m, ${pulseNs} ns, table end ${k} W past`,
      [{ t: 'fiber', len: at }, { t: 'connector', loss, refl: cRefl }, { t: 'fiber', len: B - at }, { t: 'break', refl: bRefl }], B, pulseNs, k, bRefl));
  }
  for (const [a, b] of [[4, 1.5], [3, 1]]) for (const bRefl of [-14.7, -30]) for (const pulseNs of [100, 300, 1000]) for (const k of K) {
    const W = wOf(pulseNs);
    out.push(markedBreak(`reflective before: two 0.3 dB -35 dB connectors ${a} and ${b} W before a ${bRefl} dB break at ${B} m, ${pulseNs} ns, table end ${k} W past`,
      [{ t: 'fiber', len: B - a * W }, { t: 'connector', loss: 0.3, refl: -35 }, { t: 'fiber', len: (a - b) * W }, { t: 'connector', loss: 0.3, refl: -35 }, { t: 'fiber', len: b * W }, { t: 'break', refl: bRefl }], B, pulseNs, k, bRefl));
  }
  for (const pulseNs of [10000, 20000]) for (const k of [4.5, 6, 8, 12]) {
    const W = wOf(pulseNs), B2 = 15000;
    out.push(markedBreak(`reflective before: a 0.5 dB -45 dB connector 5 W before a -14.7 dB break at ${B2} m, ${pulseNs} ns, table end ${k} W past`,
      [{ t: 'fiber', len: B2 - 5 * W }, { t: 'connector', loss: 0.5, refl: -45 }, { t: 'fiber', len: 5 * W }, { t: 'break', refl: -14.7 }], B2, pulseNs, k, -14.7));
  }
  return out;
}

/** The review-8 inputs exactly as reported (seed 11, front plus end in the table, expected at the table end). */
export function reviewEightCases(): GridCase[] {
  const W3 = wOf(300), W1 = wOf(100), Wu = wOf(1000);
  const out: GridCase[] = [
    markedBreak('review 8: 300 ns, a 3 dB -20 dB connector at 2939 m, a -30 dB break at 3000 m, table end 3183.8 m',
      [{ t: 'fiber', len: 2939 }, { t: 'connector', loss: 3, refl: -20 }, { t: 'fiber', len: 61 }, { t: 'break', refl: -30 }], 3000, 300, (3183.8 - 3000) / W3, -30),
    markedBreak('review 8: 300 ns, two 0.3 dB -35 dB connectors 4 and 1.5 W before a -14.7 dB break, table end 138 m past',
      [{ t: 'fiber', len: 3000 - 4 * W3 }, { t: 'connector', loss: 0.3, refl: -35 }, { t: 'fiber', len: 2.5 * W3 }, { t: 'connector', loss: 0.3, refl: -35 }, { t: 'fiber', len: 1.5 * W3 }, { t: 'break', refl: -14.7 }], 3000, 300, 138 / W3, -14.7),
    markedBreak('review 8: 1 us, two 0.3 dB -35 dB connectors 4 and 1.5 W before a -14.7 dB break, table end 1021 m past',
      [{ t: 'fiber', len: 3000 - 4 * Wu }, { t: 'connector', loss: 0.3, refl: -35 }, { t: 'fiber', len: 2.5 * Wu }, { t: 'connector', loss: 0.3, refl: -35 }, { t: 'fiber', len: 1.5 * Wu }, { t: 'break', refl: -14.7 }], 3000, 1000, 1021 / Wu, -14.7),
  ];
  for (const k of [4.5, 5, 6]) out.push(markedBreak(`review 8: 300 ns, a 0.3 dB -30 dB connector 1 W before a -14.7 dB break, table end ${k} W past`,
    [{ t: 'fiber', len: 3000 - W3 }, { t: 'connector', loss: 0.3, refl: -30 }, { t: 'fiber', len: W3 }, { t: 'break', refl: -14.7 }], 3000, 300, k, -14.7));
  for (const k of [7, 8, 10, 12]) out.push(markedBreak(`review 8: 100 ns, a 0.5 dB -20 dB connector 2 W before a -14.7 dB break, table end ${k} W past`,
    [{ t: 'fiber', len: 3000 - 2 * W1 }, { t: 'connector', loss: 0.5, refl: -20 }, { t: 'fiber', len: 2 * W1 }, { t: 'break', refl: -14.7 }], 3000, 100, k, -14.7));
  return out;
}

/** The review-7 inputs exactly as reported (seeds 11, 4 and 7 for the splice, the splice listed or not). */
export function reviewSevenCases(): GridCase[] {
  const out: GridCase[] = [];
  const splice = [{ t: 'fiber', len: 2969 }, { t: 'splice', loss: 0.3 }, { t: 'fiber', len: 31 }, { t: 'break', refl: -14.7 }];
  const k = (3081.7 - 3000) / wOf(100);
  for (const seed of [11, 4, 7]) {
    out.push(markedBreak(`review 7: 0.3 dB splice 31 m before a -14.7 dB break at 3000 m, 100 ns, marker 3081.7 m, seed ${seed}`, splice, 3000, 100, k, -14.7, seed));
    out.push(markedBreak(`review 7: the same with the splice listed, seed ${seed}`, splice, 3000, 100, k, -14.7, seed, [{ xM: 2969, type: 'nonreflective', lossDb: 0.3, reflDb: null }]));
  }
  const W = wOf(100);
  out.push(markedBreak('review 7: 1:2 splitter 2 W before a -14.7 dB break at 3000 m, 100 ns, marker 8 W past',
    [{ t: 'fiber', len: 3000 - 2 * W }, { t: 'splitter', ratio: 2 }, { t: 'fiber', len: 2 * W }, { t: 'break', refl: -14.7 }], 3000, 100, 8, -14.7));
  out.push(markedBreak('review 7: 0.5 dB -45 dB connector 3 W before a -14.7 dB break at 3000 m, 100 ns, marker 6 W past',
    [{ t: 'fiber', len: 3000 - 3 * W }, { t: 'connector', loss: 0.5, refl: -45 }, { t: 'fiber', len: 3 * W }, { t: 'break', refl: -14.7 }], 3000, 100, 6, -14.7));
  out.push(markedBreak('review 7: a -14.7 dB break 31 m from the port, 100 ns, marker at 113 m', [{ t: 'fiber', len: 31 }, { t: 'break', refl: -14.7 }], 31, 100, (113 - 31) / W, -14.7));
  return out;
}

/** Cells of reflectiveBeforeFamily that need the tail reading's chain terms (see gateCells). */
const CHAIN_CELLS = new Set([
      'a 0.3 dB -20 dB connector 6 W before a -14.7 dB break at 3000 m, 3000 ns, table end 16 W past',
      'a 0.3 dB -20 dB connector 6 W before a -14.7 dB break at 3000 m, 3000 ns, table end 24 W past',
      'a 0.3 dB -20 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 12 W past',
      'a 0.3 dB -20 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 16 W past',
      'a 0.3 dB -20 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 24 W past',
      'a 0.3 dB -20 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 8 W past',
      'a 0.3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 24 W past',
      'a 3 dB -20 dB connector 6 W before a -14.7 dB break at 3000 m, 3000 ns, table end 24 W past',
      'a 3 dB -20 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 12 W past',
      'a 3 dB -20 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 16 W past',
      'a 3 dB -20 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 24 W past',
      'a 3 dB -20 dB connector 6 W before a -30 dB break at 3000 m, 3000 ns, table end 8 W past',
      'a 3 dB -30 dB connector 6 W before a -14.7 dB break at 3000 m, 3000 ns, table end 16 W past',
      'a 3 dB -30 dB connector 6 W before a -14.7 dB break at 3000 m, 3000 ns, table end 24 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 100 ns, table end 12 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 100 ns, table end 16 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 100 ns, table end 24 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 100 ns, table end 8 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 1000 ns, table end 12 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 1000 ns, table end 16 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 1000 ns, table end 24 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 1000 ns, table end 8 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 300 ns, table end 12 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 300 ns, table end 16 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 300 ns, table end 24 W past',
      'a 3 dB -30 dB connector 6 W before a -30 dB break at 3000 m, 300 ns, table end 8 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 100 ns, table end 12 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 100 ns, table end 16 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 100 ns, table end 24 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 100 ns, table end 8 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 1000 ns, table end 12 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 1000 ns, table end 16 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 1000 ns, table end 24 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 1000 ns, table end 8 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 300 ns, table end 12 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 300 ns, table end 16 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 300 ns, table end 24 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 300 ns, table end 8 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 1000 ns, table end 12 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 1000 ns, table end 16 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 1000 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 1000 ns, table end 4.5 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 300 ns, table end 12 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 300 ns, table end 16 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 300 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 300 ns, table end 4.5 W past',
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 300 ns, table end 6 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 100 ns, table end 12 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 100 ns, table end 16 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 100 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 100 ns, table end 8 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 1000 ns, table end 12 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 1000 ns, table end 16 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 1000 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 1000 ns, table end 8 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 30 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 300 ns, table end 12 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 300 ns, table end 16 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 300 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -30 dB break at 3000 m, 300 ns, table end 8 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 100 ns, table end 12 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 100 ns, table end 16 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 100 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 100 ns, table end 8 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 1000 ns, table end 12 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 1000 ns, table end 16 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 1000 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 1000 ns, table end 8 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 30 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 300 ns, table end 12 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 300 ns, table end 16 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 300 ns, table end 24 W past',
      'a 3 dB -45 dB connector 6 W before a -45 dB break at 3000 m, 300 ns, table end 8 W past',
]);

/**
 * One cell per gate term of the tail reading that the default strides would not reach, so weakening the
 * term fails the default suite (review 7, round 8): each names the term it holds.
 */
export function gateCells(): GridCase[] {
  const brk = [{ t: 'fiber', len: 3000 }, { t: 'break', refl: -14.7 }];
  return [
    // lightReaches looks for light at the marker only past an echo bump on the way (echoEndIn)
    markedBreak('gate (echo bump on the way): -14.7 dB break at 3000 m, 3000 ns, table end 13.5 W past, the double bounce falling before it', brk, 3000, 3000, 13.5, -14.7),
    // a tail that reaches the floor more than the end tolerance before the table's end is a break, even where
    // the light before the reflection cannot be read (near the port): without it the marker is "not seen on
    // the trace" and the answer is not graded
    markedBreak('gate (tail to the floor before the marker): a -14.7 dB break 2 W from the port, 100 ns, table end 20 W past', [{ t: 'fiber', len: 2 * wOf(100) }, { t: 'break', refl: -14.7 }], 2 * wOf(100), 100, 20, -14.7),
    // a table end under the tail is set aside (under-reflection-tail), not taken as light reaching it
    markedBreak('gate (table end under the tail): -14.7 dB break at 3000 m, 100 ns, table end 12.5 W past', brk, 3000, 100, 12.5, -14.7),
    // review 8: connector-before cells the default stride misses, each one that a round-nine term of the tail
    // reading needs or once needed (a term that no cell needed was removed)
    ...reflectiveBeforeFamily().filter((c) => [
      'a 0.3 dB -20 dB connector 3 W before a -14.7 dB break at 3000 m, 1000 ns, table end 16 W past',
      // a connector and its own top are one reflection, not a double bounce: the break's rise is read
      'a 0.3 dB -20 dB connector 3 W before a -14.7 dB break at 3000 m, 300 ns, table end 16 W past',
      'two 0.3 dB -35 dB connectors 4 and 1.5 W before a -14.7 dB break at 3000 m, 300 ns, table end 16 W past',
      'a 0.3 dB -20 dB connector 4 W before a -14.7 dB break at 3000 m, 100 ns, table end 8 W past',
      // one saturated top over both: the range reaches the break
      'a 0.3 dB -20 dB connector 1 W before a -14.7 dB break at 3000 m, 300 ns, table end 16 W past',
      // round ten: an end at the foot of a fall from an unlisted reflection is placed no closer than its rise
      // (endFrom), found on the plateau too; reaching is measured from that rise
      'a 0.3 dB -30 dB connector 3 W before a -30 dB break at 3000 m, 30 ns, table end 24 W past',
      'a 0.3 dB -30 dB connector 1 W before a -30 dB break at 3000 m, 100 ns, table end 12 W past',
      'a 3 dB -30 dB connector 6 W before a -45 dB break at 3000 m, 3000 ns, table end 8 W past',
      // the last reflection in one long top is an echo source: its double bounce is not the end
      'a 0.3 dB -20 dB connector 1 W before a -14.7 dB break at 3000 m, 3000 ns, table end 8 W past',
      'a 0.3 dB -20 dB connector 1 W before a -14.7 dB break at 3000 m, 3000 ns, table end 16 W past',
      // round eleven: an end at the end of a saturated top is no reflection of its own (the proof needs a climb to
      // the top), so the range reaches back to the break's rise
      'a 3 dB -45 dB connector 6 W before a -14.7 dB break at 3000 m, 3000 ns, table end 16 W past',
    ].some((n) => c.name === 'reflective before: ' + n)).map((c) => ({ ...c, name: 'gate (' + c.name + ')' })),
    // the connector-before cells that read wrong with six of round nine's terms taken out together; the two
    // kept (the chain out of fiber-like light, no walk back from a stronger end) each fail some of them
    ...reflectiveBeforeFamily().filter((c) => CHAIN_CELLS.has(c.name.slice('reflective before: '.length))).map((c) => ({ ...c, name: 'gate (chain): ' + c.name })),
    // a saturated 3 ns reflection is one wide top, not two reflections (no dip between): the end stays
    ...sweepCases(600, 7).filter((c) => /^sweep 530:/.test(c.name)).map((c) => ({ ...c, name: 'gate (one wide top): ' + c.name })),
    // the front of a 20 us shot rises over kilometres: with no backscatter before it to confirm a reflection, a
    // top must fall the end step within 1.5 pulse widths, or the walk back takes the front's rise for the end
    ...sweepCases(150, 7).filter((c) => /^sweep (114|145):/.test(c.name)).map((c) => ({ ...c, name: 'gate (front of a long pulse): ' + c.name })),
  ];
}

const FULL = !!process.env.END_FAMILY_FULL;
const gridCases = (full: boolean): GridCase[] => [
  ...breakGrid(), ...healthyGrid(), ...pulseGrid(), ...tailFamily(full ? 1 : 8), ...connectorFamily(full ? 1 : 8),
  ...eventBeforeFamily(full ? 1 : 6), ...nearPortFamily(full ? 1 : 3), ...reflectiveBeforeFamily(full ? 1 : 12),
  ...reviewSevenCases(), ...reviewEightCases(), ...gateCells(), ...namedCases(),
];
/** The grid: every cell under END_FAMILY_FULL=1 (npm run test:end-full), a sample of the families otherwise. */
export const allGridCases = (): GridCase[] => gridCases(FULL);
/** Every cell, whatever END_FAMILY_FULL says (to check names against). */
export const allGridCasesFull = (): GridCase[] => gridCases(true);

// ── a generated sweep off the grid (the reviewers' method): random variants per family, judged only on
// the answers that are never right. A broken fiber never reads as reaching (or PASS) and points at the
// break; a healthy fiber never reads as a break.

/** A small seeded generator (mulberry32), so the sweep is the same on every run. */
function prng(seed0: number): () => number {
  let a = seed0 >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sweepCases(count: number, seed0 = 20261127): GridCase[] {
  const r = prng(seed0);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const out: GridCase[] = [];
  for (let i = 0; i < count; i++) {
    const pulseNs = pick([3, 10, 30, 100, 300, 1000, 3000, 10000, 20000]);
    const W = wOf(pulseNs);
    const scale = pulseNs >= 10000 ? 3 : pulseNs >= 3000 ? 1.5 : 1;
    const seed = 1 + Math.floor(r() * 50);
    const family = r();
    if (family < 0.15) {
      // a strong break with the table's end on its receiver tail (review 7)
      const p2 = pick([100, 300, 1000, 3000]), W2 = wOf(p2), k = 2 + 0.5 * Math.floor(r() * 37), refl = pick([-14.7, -20, -30, -45]);
      const B = 3000, M = B + k * W2, L = r() < 0.5 ? M : 3 * B + 40 * W2, records = Math.max(0.02 * L, 50);
      out.push({
        name: `sweep ${i}: tail ${refl} dB break at ${B} m, ${p2} ns, table end ${k} W past, expected ${Math.round(L)} m, seed ${seed}`,
        bytes: () => sim([{ t: 'fiber', len: B }, { t: 'break', refl }], p2, Math.max(20000, 2 * L), (d) => [front, endAt(d(M), refl)], seed),
        expectedEndM: L, must: 'break', mustEither: ['break'], atM: B, tolM: Math.max(1.5 * W2, 50), honestRange: true, hiddenCannotOk: true,
        ...(L - B <= Math.max(records, W2) + W2 / 8 ? { recordsReachOk: true } : {}),
      });
      continue;
    }
    if (family < 0.3) {
      // a healthy fiber past a lossy reflective connector (review 7)
      const p2 = pick([100, 300, 1000]), W2 = wOf(p2), k = pick([0.5, 1, 2, 3, 4, 6, 8, 12, 16, 20]);
      const loss = pick([3, 6, 9, 12]), refl = pick([-14.7, -25, -35]), far = pick([-14.7, -40, -60]), C = 3000, F = C + k * W2;
      out.push({
        name: `sweep ${i}: healthy past a ${loss} dB ${refl} dB connector, ${p2} ns, ${k} W of fiber to a ${far} dB far end, seed ${seed}`,
        bytes: () => sim([{ t: 'fiber', len: C }, { t: 'connector', loss, refl }, { t: 'fiber', len: k * W2 }, { t: 'end', refl: far }], p2, 20000, (d) => [front, endAt(d(F), far)], seed),
        expectedEndM: F, must: 'reaches', mustEither: ['reaches'], hiddenCannotOk: true,
      });
      continue;
    }
    if (r() < 0.6) {
      // a break, alone or past a splitter or a launch cable
      // (a break at least 4 pulse widths in, and short of the records by more than 8 pulse widths: the
      // product's end tolerance is 4 W, and a marker up to 2 W past the break is the same end, so at long
      // pulses a shortfall inside about 6 W reads as reaching, by design: listed in the report)
      const B = Math.round(Math.max((2500 + r() * 4000) * scale, 4 * W + 1500)), L = Math.round(Math.max(B * (1.6 + r()), B + 8 * W));
      const refl = pick([-14.7, -25, -35, -45, -55, null]);
      const before = pick(['nothing', 'nothing', 'splitter', 'launch'] as const);
      const ratio = pick([4, 8, 16]);
      const els: any[] = before === 'splitter' ? [{ t: 'fiber', len: B / 2 }, { t: 'splitter', ratio }, { t: 'fiber', len: B / 2 }]
        : before === 'launch' ? [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.2, refl: -45 }, { t: 'fiber', len: B - 1000 }]
        : [{ t: 'fiber', len: B }];
      els.push({ t: 'break', refl });
      // (marker offsets in units of max(2 W, 25 m): a little past stays inside the 4 W same-end tolerance)
      const offset = pick([0, 0.5, 1, 'far', 'absent', 'listed', -1] as const);
      const markerAt = (d: (m: number) => number) => (offset === 'far' ? d(L) : typeof offset === 'number' ? d(B) + offset * Math.max(2 * W, 25) : null);
      const table = (d: (m: number) => number): Ev[] => {
        const t: Ev[] = [front];
        if (before === 'splitter') t.push({ xM: d(B / 2), type: 'splitter', lossDb: splitLoss(ratio), reflDb: null });
        if (before === 'launch') t.push({ xM: d(1000), type: 'reflective', lossDb: 0.2, reflDb: -45 });
        if (offset === 'listed') t.push(plainAt(d(B), refl));
        const m = markerAt(d);
        if (m !== null) t.push(endAt(m, offset === 'far' ? -30 : refl));
        return t;
      };
      const near = typeof offset === 'number' && offset > 0 ? offset * Math.max(2 * W, 25) : 0;
      out.push({
        name: `sweep ${i}: break ${refl ?? 'non-reflective'} dB at ${B} m, ${pulseNs} ns, ${before}${before === 'splitter' ? ' 1:' + ratio : ''}, marker ${offset}, seed ${seed}`,
        bytes: () => sim(els, pulseNs, Math.max(2 * L, 4 * B), table, seed),
        expectedEndM: L, must: 'break', mustEither: ['break', 'cannot'], atM: B, tolM: Math.max(1.5 * W, 50) + near, honestRange: true,
      });
    } else {
      // a healthy fiber: plain, past a splitter, with an angled far end, a launch cable, with or without an end flag
      const L = Math.round((3000 + r() * 9000) * scale);
      const endRefl = pick([-14.7, -40, -60]);
      const ratio = pick([0, 0, 8, 32, 64]);
      const launch = r() < 0.3;
      const flag = r() < 0.7;
      const els: any[] = [];
      if (launch) els.push({ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.2, refl: -45 });
      if (ratio) els.push({ t: 'fiber', len: L / 2 }, { t: 'splitter', ratio }, { t: 'fiber', len: L / 2 });
      else els.push({ t: 'fiber', len: L });
      els.push({ t: 'end', refl: endRefl });
      const lm = launch ? 1000 : 0;
      const table = (d: (m: number) => number): Ev[] => {
        const t: Ev[] = [front];
        if (launch) t.push({ xM: d(1000), type: 'reflective', lossDb: 0.2, reflDb: -45 });
        if (ratio) t.push({ xM: d(lm + L / 2), type: 'splitter', lossDb: splitLoss(ratio), reflDb: null });
        if (flag) t.push(endAt(d(lm + L), endRefl));
        return t;
      };
      out.push({
        name: `sweep ${i}: healthy ${L} m, ${pulseNs} ns, ${ratio ? '1:' + ratio + ' splitter, ' : ''}far end ${endRefl} dB, ${launch ? 'launch cable, ' : ''}${flag ? 'end flag' : 'no end flag'}, seed ${seed}`,
        bytes: () => sim(els, pulseNs, Math.max(1.6 * (L + lm), (L + lm) + 4 * W), table, seed),
        expectedEndM: L + lm, must: 'reaches', mustEither: ['reaches', 'cannot'],
      });
    }
  }
  return out;
}
