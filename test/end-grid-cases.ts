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
}

const LAMBDA = 1550;
const N_FIBER = BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, LAMBDA);
const wOf = (pulseNs: number) => BSEngine.pulseWidthM(pulseNs, N_FIBER);

type Ev = { xM: number; type: TraceEvent['type']; lossDb: number | null; reflDb: number | null };
function sim(elements: any[], pulseNs: number, rangeM: number, table: (d: (m: number) => number) => Ev[], seed = 3): Uint8Array {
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
  const littleBefore = marker === 'little-before';
  return {
    name: `break ${refl}, ${pulseNs} ns, marker ${marker}, ${between}`,
    bytes: () => sim(els, pulseNs, range, table),
    expectedEndM: L,
    must: 'break',
    atM: littleBefore ? B - Math.max(4 * W, 100) : B,
    // (a marker a little past the break, inside the end tolerance, is the same end: the answer may sit at it)
    tolM: Math.max(1.5 * W, 50) + (marker === 'little-past' ? near : 0),
    ...(littleBefore ? { unsure: 'a marker before the break: the answer is a break at the marker, not where the light ends' } : {}),
  };
}

/** Breaks: reflectance x pulse x marker, nothing between; then what lies between, at two pulses and two markers. */
export function breakGrid(): GridCase[] {
  const out: GridCase[] = [];
  for (const refl of Object.keys(BREAK_REFL)) for (const pulseNs of [10, 100, 1000, 10000]) for (const m of MARKERS) out.push(breakCase(refl, pulseNs, m, 'nothing'));
  for (const refl of Object.keys(BREAK_REFL)) for (const pulseNs of [100, 1000]) for (const between of ['splitter-8', 'splitter-128', 'noise-event', 'ghost'] as const) for (const m of ['at', 'far-past'] as const) {
    const c = breakCase(refl, pulseNs, m, between);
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
  const ghostLink = (connM: number, breakM: number, refl: number) => [{ t: 'fiber', len: connM }, { t: 'connector', loss: 0.3, refl }, { t: 'fiber', len: breakM - connM }, { t: 'end', refl: -14.7 }];
  // round 1 (the lead and the first sweep)
  for (const seedN of [5, 9]) out.push(brk(`lead: -35 dB connector at 2.5 km, break at 5 km (2 x 2.5 km), seed ${seedN}`, () => sim(ghostLink(2500, 5000, -35), 100, 20000, (d) => [front, { xM: d(2500), type: 'reflective', lossDb: 0.3, reflDb: -35 }, endAt(d(5000), -14.7)], seedN), 10000, 5000));
  out.push(brk('lead: control, break at 5.3 km', () => sim(ghostLink(2500, 5300, -35), 100, 20000, (d) => [front, { xM: d(2500), type: 'reflective', lossDb: 0.3, reflDb: -35 }, endAt(d(5300), -14.7)], 5), 10000, 5300));
  out.push(brk('lead: control, -55 dB connector', () => sim(ghostLink(2500, 5000, -55), 100, 20000, (d) => [front, { xM: d(2500), type: 'reflective', lossDb: 0.3, reflDb: -55 }, endAt(d(5000), -14.7)], 5), 10000, 5000));
  out.push(brk('sweep: light ends at 5 km, the table end at 10 km (P3)', () => handSor({ lightEndM: 5000, markerM: 10000 }), 10000, 5000));
  // round 2
  out.push({ name: 'review 2: a hand-built far-end reflection 8 dB over the noise at the marker', bytes: () => handSor({ lightEndM: 5000, markerM: 10000, endSpikeDb: 8 }), expectedEndM: 10000, must: 'reaches' });
  out.push(brk('review 2: no end flag, the break listed as a plain reflection', () => handSor({ lightEndM: 5000, markerM: null, listAtLight: true }), 10000, 5000));
  out.push(brk('review 2: 1 us, light ends at 9.2 km, marker at 10 km', () => handSor({ lightEndM: 9200, markerM: 10000, pulseNs: 1000, dx: 2, n: 15000 }), 10000, 9200, 1.5 * wOf(1000)));
  out.push(brk('review 2: 10 us, light ends at 32 km, marker at 40 km', () => handSor({ lightEndM: 32000, markerM: 40000, pulseNs: 10000, dx: 4, n: 20000 }), 40000, 32000, 1.5 * wOf(10000)));
  out.push(brk('review 2: a table reflection at 7 km in the noise between', () => handSor({ lightEndM: 5000, markerM: 10000, extra: [7000] }), 10000, 5000));
  out.push(brk('review 2: noise 2 dB higher between the ends', () => handSor({ lightEndM: 5000, markerM: 10000, raiseBetweenDb: 2 }), 10000, 5000, Math.max(1.5 * W, 50),
    'a 38 dB cliff, then 5 km 2 dB over the later noise, no reflection or step at the marker: read as a break (FAIL); the reviewer preferred cannot tell. Neither says PASS'));
  out.push(brk('review 2: noise clipped flat after the light', () => handSor({ lightEndM: 5000, markerM: 10000, clipDb: -45.5 }), 10000, 5000));
  out.push(brk('review 2: the light with no loss at its end, marker far past (a re-saved file)', () => handSor({ lightEndM: 5000, markerM: 10000, listAtLight: true }), 10000, 5000));
  out.push({ name: 'review 2: a loss listed where the light ends, marker far past', bytes: () => handSor({ lightEndM: 5000, markerM: 10000, listLossAtLight: 18 }), expectedEndM: 10000, must: 'cannot' });
  out.push(brk('review 2 note: a marker 500 m before the real end of a healthy fiber', () => handSor({ lightEndM: 10000, markerM: 9500 }), 10000, 9500, 1, 'the trace shows light 500 m past the marker; the answer is a break at the marker'));
  out.push({ name: 'review 2 note: a trace that fades into the noise at the OTDR\'s marker', bytes: () => handSor({ lightEndM: 0, markerM: 10530, fade: true }), expectedEndM: 20000, must: 'cannot' });
  // round 3
  for (const pulseNs of [10, 30, 300, 3000]) {
    out.push(brk(`review 3: -14.7 dB break at 4 km, table end at 9 km, ${pulseNs} ns`, () => sim([{ t: 'fiber', len: 4000 }, { t: 'break', refl: -14.7 }], pulseNs, pulseNs <= 30 ? 12000 : 20000, (d) => [front, endAt(d(9000), -30)]), 9000, 4000, Math.max(1.5 * wOf(pulseNs), 50)));
  }
  out.push({
    name: 'review 3: 60 km at 10 ns, fades at about 32 km, no end flag, last table event at the fade',
    bytes: () => {
      // first find where this shot's light fades (the engine's end), then list a table event there
      const els = [{ t: 'fiber', len: 60000 }, { t: 'end', refl: -14.7 }];
      const t = analyzeTrace(parseSor(sim(els, 10, 70000, () => [front])));
      const fadeM = t.engineEvents.find((e) => e.type === 'end')!.xM;
      return sim(els, 10, 70000, () => [front, plainAt(fadeM, null)]);
    },
    expectedEndM: 60000, must: 'cannot',
  });
  out.push(brk('review 3: no end flag, a break at 500 m taken as the launch cable end', () => sim([{ t: 'fiber', len: 500 }, { t: 'break', refl: -14.7 }], 100, 20000, (d) => [front, plainAt(d(500), -14.7)]), 9000, 500));
  out.push(brk('review 3: the marker within 20 m of the end of the record', () => handSor({ lightEndM: 5000, markerM: 19990 }), 20000, 5000));
  return out;
}

export const allGridCases = (): GridCase[] => [...breakGrid(), ...healthyGrid(), ...namedCases()];
