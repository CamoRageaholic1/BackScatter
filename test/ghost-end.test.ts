/**
 * Where the light ends is the answer the product promises, so two heuristics must never hide it:
 *  - the ghost heuristic (src/trace/analyze.ts flagGhosts): a real break that sits where a double bounce
 *    of a strong reflection would fall is still the break. An echo leaves the level the same on both sides;
 *    an end has backscatter before it and noise after it. True ghosts, inside the span and past the end,
 *    are still flagged and still never picked.
 *  - the OTDR's end marker: when the trace falls to the noise well before the marker with only noise
 *    between them, the end is where the light stops, and the finding says why.
 * Simulated shots (src/multi/sim.ts) and hand-built samples only: no real plant data.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deterministicAsk } from '../src/agent/deterministic.js';
import { BSEngine } from '../src/engine.js';
import { simShot } from '../src/multi/sim.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace, engineEvents, pickFaultEvent, traceToSor } from '../src/trace/analyze.js';
import type { TraceEvent } from '../src/contract.js';
import { defaultDeps } from '../src/tools/deps.js';
import { describeEvent, findFault, pointRange } from '../src/tools/finding.js';
import { analyzeBytes, refinePick } from '../src/tools/service.js';
import type { ServiceCtx } from '../src/tools/types.js';
import { withUnits } from '../src/units.js';
import { testConfig, testCtx } from './service-doubles.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

const ctx = (): ServiceCtx => testCtx({}, defaultDeps(testConfig({})));
const load = async (c: ServiceCtx, bytes: Uint8Array) => (await analyzeBytes(c, bytes, 'sim.sor')).stored.id;

/** A connector at connM and a reflective break at breakM (the lead's reproduction). */
const breakLink = (connM: number, breakM: number, connReflDb: number) => ({
  elements: [{ t: 'fiber', len: connM }, { t: 'connector', loss: 0.3, refl: connReflDb }, { t: 'fiber', len: breakM - connM }, { t: 'end', refl: -14.7 }],
});

describe('a break at a ghost position is still the break', () => {
  // 2 x 2,500 m - 0 m = 5,000 m: the front and a -35 dB connector put a ghost position right on the break
  const shots: Array<{ name: string; connM: number; breakM: number; refl: number; pulseNs: number; seed: number; expectedM?: number; rangeM?: number }> = [];
  for (const seed of [5, 9, 3]) shots.push({ name: `break at 2 x connector, 100 ns, seed ${seed}`, connM: 2500, breakM: 5000, refl: -35, pulseNs: 100, seed });
  // (at 10 us the break's own receiver tail hides the trace to about 14.4 km, so an expected length of 10 km
  // under it is cannot tell, not a break: the expected length there is past the tail)
  for (const pulseNs of [1000, 10000]) shots.push({ name: `break at 2 x connector, ${pulseNs} ns (tolerance about ${pulseNs / 5} m)`, connM: 2500, breakM: 5000, refl: -35, pulseNs, seed: 5, ...(pulseNs === 10000 ? { expectedM: 25000, rangeM: 40000 } : {}) });
  shots.push({ name: 'control: break off the ghost position', connM: 2500, breakM: 5300, refl: -35, pulseNs: 100, seed: 5 });
  shots.push({ name: 'control: a weak connector makes no ghost source', connM: 2500, breakM: 5000, refl: -55, pulseNs: 100, seed: 5 });

  for (const s of shots) {
    it(s.name + ': Break, FAIL, the end is not a ghost', async () => {
      const shot = simShot(breakLink(s.connM, s.breakM, s.refl), { lambda: 1550, pulseNs: s.pulseNs, seed: s.seed, rangeM: s.rangeM ?? 20000 });
      const expectedLengthM = s.expectedM ?? 10000;
      const W = BSEngine.pulseWidthM(s.pulseNs, shot.trace.meta.ior);
      const end = shot.trace.events.find((e) => e.type === 'end')!;
      assert.ok(end && Math.abs(end.xM - s.breakM) <= Math.max(W, 10), `end at ${end?.xM}`);
      assert.ok(!end.flags.includes('possible-ghost'), 'where the light ends is never flagged a ghost: ' + end.flags.join(','));
      const c = ctx();
      const id = await load(c, shot.bytes);
      const f = await findFault(c, { traceId: id, expectedLengthM });
      assert.equal(f.outcome, 'break');
      assert.equal(f.point.event.type, 'end');
      assert.ok(Math.abs(f.point.displayM - s.breakM) <= Math.max(W, 10), `picked ${f.point.displayM}`);
      assert.equal(f.grade?.pass, false, 'a broken fiber never grades PASS');
      const a = await deterministicAsk(c, { traceId: id, expectedLengthM });
      assert.match(a.answer, /^Break: the light ends/);
      assert.doesNotMatch(a.answer, /not a break/);
    });
  }

  it('a person\'s ghost label is the only thing that takes the end out of the pick', () => {
    const shot = simShot(breakLink(2500, 5000, -35), { lambda: 1550, pulseNs: 100, seed: 5 }, {}, {});
    const t = shot.trace;
    const end = t.events.find((e) => e.type === 'end')!;
    // the heuristic flag alone: still the pick
    const flagged = { ...t, events: t.events.map((e) => (e === end ? { ...e, flags: [...e.flags, 'possible-ghost'] } : e)) };
    assert.equal(pickFaultEvent(flagged, { expectedEndM: 10000 }).event.id, end.id);
    // a person's ghost label: out of the pick
    const labeled = simShot(breakLink(2500, 5000, -35), { lambda: 1550, pulseNs: 100, seed: 5 }, {}, { [end.id]: 'ghost' }).trace;
    assert.notEqual(pickFaultEvent(labeled, { expectedEndM: 10000 }).event.id, end.id);
  });
});

describe('true ghosts are still flagged and never picked', () => {
  it('a ghost inside the span (two -20 dB connectors at 1 and 3 km: echo at 5 km), 100 ns and 1 us', async () => {
    const link = { elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -20 }, { t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.3, refl: -20 }, { t: 'fiber', len: 7000 }, { t: 'end', refl: -40 }] };
    for (const pulseNs of [100, 1000]) {
      const shot = simShot(link, { lambda: 1550, pulseNs, seed: 1 });
      const g = shot.trace.events.find((e) => Math.abs(e.xM - 5000) < 20);
      assert.ok(g && g.flags.includes('possible-ghost'), `${pulseNs} ns: the echo at 5 km is flagged`);
      const end = shot.trace.events.find((e) => e.type === 'end')!;
      assert.ok(Math.abs(end.xM - 10000) < 20 && !end.flags.includes('possible-ghost'));
      const c = ctx();
      const id = await load(c, shot.bytes);
      // (the 1 km connector reads as the end of a launch cable: the expected length is past it)
      const lengthM = 10000 - (shot.trace.launch.xM ?? 0);
      const f = await findFault(c, { traceId: id, expectedLengthM: lengthM });
      assert.notEqual(f.point.event.id, g.id, 'the ghost is not the pick');
      assert.notEqual(f.outcome, 'break');
      // it does not bear on the pick, so it adds no warning; naming it does
      assert.ok(!f.warnings.some((w) => /possible ghost/.test(w)), f.warnings.join(' | '));
      const d = await describeEvent(c, { traceId: id, eventId: g.id, expectedLengthM: lengthM });
      assert.ok(d.warnings.some((w) => /possible ghost/.test(w) && /a ghost moves, a real event stays/.test(w)), d.warnings.join(' | '));
    }
  });

  it('a real connector 1.5 W past another, a third 2.5 W before them, is no ghost: graded, its -20 dB fails the shot', async () => {
    // (round fifteen's review: the proof's echo skip asks with half the tolerance, a ghost flag with the whole one; with the
    // half, the -20 dB connector at 3,040.8 m sat on 3,025.5 + 3,025.5 - 3,000 and was flagged and left ungraded: PASS)
    const els = [{ t: 'fiber', len: 3000 }, { t: 'connector', loss: 0.3, refl: -40 }, { t: 'fiber', len: 25.5 }, { t: 'connector', loss: 0.3, refl: -40 }, { t: 'fiber', len: 15.3 }, { t: 'connector', loss: 0.1, refl: -20 }, { t: 'fiber', len: 9000 - 3040.8 }, { t: 'end', refl: -14.7 }];
    const res: any = BSEngine.simulate({ elements: els }, { lambda: 1550, pulseNs: 100, rangeM: 20000, avgSec: 30, seed: 11 });
    res.timestamp = 1700000000;
    const n = BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, 1550), d = (m: number) => (m * n) / res.settings.ior;
    const table = [{ xM: 0, type: 'front', reflDb: -50, lossDb: null }, { xM: d(3000), type: 'reflective', reflDb: -40, lossDb: 0.3 }, { xM: d(3025.5), type: 'reflective', reflDb: -40, lossDb: 0.3 }, { xM: d(3040.8), type: 'reflective', reflDb: -20, lossDb: 0.1 }, { xM: d(9000), type: 'end', reflDb: -14.7, lossDb: null }]
      .map((e, i) => ({ id: 'e' + i, source: 'sor', index: i, saturated: false, attBeforeDbPerKm: null, flags: [], ...e })) as TraceEvent[];
    const c = ctx();
    const st = (await analyzeBytes(c, traceToSor(res, table), 'three.sor')).stored;
    const conn = st.trace.events.find((e) => Math.abs(e.xM - d(3040.8)) < 3 && e.reflDb !== null && e.reflDb > -25);
    assert.ok(conn && !conn.flags.includes('possible-ghost'), 'the -20 dB connector is not flagged a ghost');
    const f = await findFault(c, { traceId: st.id, expectedLengthM: d(9000) });
    assert.equal(f.grade?.pass, false, 'the -20 dB connector fails the shot');
  });

  it('a ghost past the end, in the noise (listed in the event table), is flagged and not picked', async () => {
    const link = { elements: [{ t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.3, refl: -25 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 }] };
    const res = BSEngine.simulate(link, { lambda: 1550, pulseNs: 100, rangeM: 20000, avgSec: 30, seed: 1 });
    res.timestamp = 1700000000;
    const echo = (res.truth.ghosts as Array<{ x: number; levelDb: number }>).filter((g) => g.x > 6000).sort((a, b) => b.levelDb - a.levelDb)[0];
    assert.ok(echo && Math.abs(echo.x - 8000) < 20, 'the simulator puts an echo at 2 x 5 km - 2 km');
    // the OTDR lists the echo as a reflection past the end, as units do
    const evs: TraceEvent[] = engineEvents(BSEngine.analyze(res), 0);
    evs.push({ id: 'g', source: 'sor', index: 0, xM: echo.x, type: 'reflective', lossDb: 0, reflDb: -45, saturated: false, attBeforeDbPerKm: null, flags: [] });
    const bytes = traceToSor(res, evs);
    const t = analyzeTrace(parseSor(bytes));
    const g = t.events.find((e) => Math.abs(e.xM - echo.x) < 5)!;
    assert.ok(g.flags.includes('possible-ghost') && g.flags.includes('beyond-end'), g.flags.join(','));
    const end = t.events.find((e) => e.type === 'end')!;
    assert.ok(Math.abs(end.xM - 5000) < 20 && !end.flags.includes('possible-ghost'));
    const c = ctx();
    const id = await load(c, bytes);
    // (the 2 km connector reads as the end of a launch cable: the expected length is past it)
    const launchM = t.launch.detected ? t.launch.xM ?? 0 : 0;
    for (const expectedEndM of [5000, 10000]) {
      const f = await findFault(c, { traceId: id, expectedLengthM: expectedEndM - launchM });
      assert.notEqual(f.point.event.id, g.id, 'never the echo');
      if (expectedEndM === 10000) {
        assert.equal(f.point.event.id, end.id, 'short of the records: the end is the break');
        assert.equal(f.outcome, 'break');
      } else assert.equal(f.reachesExpected, true);
    }
  });
});

// ── the OTDR's end marker against the end the trace shows (hand-built samples)

let seed = 1;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, rnd()))) * Math.cos(2 * Math.PI * rnd());

interface Hand {
  /** backscatter (0.2 dB/km from -5 dB) to here, then noise around -45 dB */
  lightEndM: number;
  /** the event table's end of fiber; null: the table has no end marker */
  markerM: number | null;
  pulseNs?: number;
  dx?: number;
  n?: number;
  /** list the place the light ends as a plain reflection in the table */
  listAtLight?: boolean;
  /** more plain reflections in the table */
  extra?: number[];
  /** a reflection this many dB over the noise, one pulse width long, at the marker */
  endSpikeDb?: number;
  /** noise this many dB higher between the light's end and the marker */
  raiseBetweenDb?: number;
  /** the noise clipped flat at this level (a display floor) */
  clipDb?: number;
}

/** Hand-built samples (no plant data) with the event table an OTDR or PC software might store. */
function handSor(o: Hand): Uint8Array {
  seed = 1;
  const dx = o.dx ?? 0.5, n = o.n ?? 40000, y = new Float32Array(n);
  const W = (o.pulseNs ?? 100) * 0.102;
  for (let i = 0; i < n; i++) {
    const x = i * dx;
    let v = x <= o.lightEndM ? -5 - 0.2 * x / 1000 + 0.01 * gauss() : -45 + gauss();
    if (x > o.lightEndM && o.raiseBetweenDb && o.markerM !== null && x < o.markerM) v += o.raiseBetweenDb;
    if (o.endSpikeDb !== undefined && o.markerM !== null && x >= o.markerM && x < o.markerM + W) v = -45 + o.endSpikeDb + 0.3 * gauss();
    if (o.clipDb !== undefined && x > o.lightEndM) v = Math.max(o.clipDb, v);
    y[i] = v;
  }
  for (let i = 0; i < 5; i++) y[i] = 0;
  const refl = (distanceM: number, isEnd: boolean, reflectanceDb = -30) => ({ distanceM, spliceLossDb: 0, reflectanceDb, slopeDbPerKm: 0.2, isEnd, kind: 'reflective' as const });
  const events = [{ distanceM: 0, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' as const }];
  if (o.listAtLight) events.push(refl(o.lightEndM, false));
  for (const x of o.extra ?? []) events.push(refl(x, false, -50));
  if (o.markerM !== null) events.push(refl(o.markerM, true));
  events.sort((a, b) => a.distanceM - b.distanceM);
  return writeSor({
    general: { cableId: 'TEST', fiberId: '1', comment: 'hand-built' },
    wavelengthNm: 1550, pulseNs: o.pulseNs ?? 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, averagingTimeS: 30, timestamp: 1700000000, spacingM: dx, samplesDb: y,
    events, eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: o.markerM ?? o.lightEndM },
  });
}
const markerSor = (lightEndM: number, markerM: number) => handSor({ lightEndM, markerM });

async function answer(bytes: Uint8Array, expectedEndM: number) {
  const c = ctx();
  const st = (await analyzeBytes(c, bytes, 'x.sor')).stored;
  const launchM = st.trace.launch.detected ? st.trace.launch.xM ?? 0 : 0;
  return { t: st.trace, f: await findFault(c, { traceId: st.id, expectedLengthM: expectedEndM - launchM }) };
}

describe('the end the trace shows wins over an OTDR end marker in the noise', () => {
  it('light ends at 5 km, the marker says 10 km: Break at 5 km, FAIL, and the finding says why (in feet)', async () => {
    const bytes = markerSor(5000, 10000);
    const t = analyzeTrace(parseSor(bytes));
    assert.ok(t.endM !== null && Math.abs(t.endM - 5000) < 30, 'endM ' + t.endM);
    const marker = t.events.find((e) => e.source === 'sor' && Math.abs(e.xM - 10000) < 1)!;
    assert.ok(marker.type !== 'end' && marker.flags.includes('past-light-end') && marker.flags.includes('beyond-end'), marker.type + ' ' + marker.flags.join(','));
    const c = ctx();
    const id = await load(c, bytes);
    const f = await withUnits('ft', () => findFault(c, { traceId: id, expectedLengthM: 10000 }));
    assert.equal(f.outcome, 'break');
    assert.ok(Math.abs(f.point.displayM - 5000) < 30);
    assert.equal(f.grade?.pass, false);
    assert.notEqual(f.confidence, 'high');
    const w = f.warnings.find((x) => /past the end of the light/.test(x));
    assert.ok(w, f.warnings.join(' | '));
    assert.match(w, /32,808 ft/, 'the marker, in the reader\'s unit');
    assert.match(w, /16,3\d\d ft/, 'where the light stops, in the reader\'s unit');
    assert.doesNotMatch(w, /\d m\b/, 'stored in meters, written in feet');
    const a = await deterministicAsk(c, { traceId: id, expectedLengthM: 10000 });
    assert.match(a.answer, /^Break: the light ends/);
    assert.doesNotMatch(a.answer, /reaches its expected length/);
  });

  it('control: the light really reaches the 10 km marker: no change', async () => {
    const t = analyzeTrace(parseSor(markerSor(10000, 10000)));
    assert.ok(t.endM !== null && Math.abs(t.endM - 10000) < 1);
    assert.ok(!t.events.some((e) => e.flags.includes('past-light-end')));
    const c = ctx();
    const f = await findFault(c, { traceId: await load(c, markerSor(10000, 10000)), expectedLengthM: 10000 });
    assert.equal(f.outcome, 'reaches_expected');
    assert.ok(!f.warnings.some((w) => /end marker/.test(w)));
  });
});

// A simulated PON leg with the table an OTDR writes for it: the splitter step at 5 km, the far end at 10 km.
function splitterSor(ratio: number, pulseNs: number, endReflDb: number): Uint8Array {
  const link = { elements: [{ t: 'fiber', len: 5000 }, { t: 'splitter', ratio }, { t: 'fiber', len: 5000 }, { t: 'end', refl: endReflDb }] };
  const res = BSEngine.simulate(link, { lambda: 1550, pulseNs, rangeM: 20000, avgSec: 30, seed: 3 });
  res.timestamp = 1700000000;
  const d = (m: number) => (m * BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, 1550)) / res.settings.ior;
  const ev = (id: string, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null): TraceEvent => ({ id, source: 'sor', index: 0, xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: null, flags: [] });
  return traceToSor(res, [ev('a', 0, 'front', null, -50), ev('b', d(5000), 'splitter', 10 * Math.log10(ratio) + 1, null), ev('c', d(10000), 'end', null, endReflDb)]);
}

describe('light that reaches the OTDR\'s end marker keeps it', () => {
  // past a big splitter the backscatter is under the noise, but the far-end reflection stands out of it
  const legs: Array<[number, number, number]> = [[64, 100, -14.7], [128, 100, -14.7], [64, 1000, -14.7], [64, 100, -40]];
  for (const [ratio, pulseNs, refl] of legs) {
    it(`1:${ratio} splitter at 5 km, ${pulseNs} ns, ${refl} dB far end at 10 km: no break`, async () => {
      const { t, f } = await answer(splitterSor(ratio, pulseNs, refl), 10000);
      assert.ok(t.endM !== null && Math.abs(t.endM - 10000) < 20, 'endM ' + t.endM);
      assert.ok(!t.events.some((e) => e.flags.includes('past-light-end')));
      assert.notEqual(f.outcome, 'break');
      assert.equal(f.reachesExpected, true);
    });
  }

  it('a hand-built far-end reflection 8 dB over the noise at the marker: no break', async () => {
    const { t, f } = await answer(handSor({ lightEndM: 5000, markerM: 10000, endSpikeDb: 8 }), 10000);
    assert.ok(t.endM !== null && Math.abs(t.endM - 10000) < 1);
    assert.equal(f.outcome, 'reaches_expected');
  });

  it('what one trace cannot settle: an APC far end (-60 dB) past a 1:64 splitter the OTDR measured: cannot tell, no PASS, both readings named', async () => {
    // Neither backscatter nor a reflection reaches the noise past 5 km, but the OTDR's table measured a loss
    // across the splitter (it saw light past it): not a break, not reaching, no verdict, and the tech is
    // told to shoot from the far end.
    const { t, f } = await answer(splitterSor(64, 100, -60), 10000);
    assert.ok(t.endM !== null && Math.abs(t.endM - 10000) < 20, 'the table end stays the end');
    assert.notEqual(f.outcome, 'break');
    assert.equal(f.reachesExpected, false);
    assert.ok(f.grade === null || f.grade.pass === false, 'never PASS');
    assert.equal(f.confidence, 'low');
    assert.ok(f.warnings.some((w) => /^No light is seen past .* the OTDR's table ends at .* lists a .* dB loss at .*The far end is not confirmed.*Shoot from the far end/.test(w)), f.warnings.join(' | '));
  });

  it('the same light with no loss measured where it ends (a reflection at a break, as a re-saved file lists it): Break', async () => {
    const { f } = await answer(handSor({ lightEndM: 5000, markerM: 10000, listAtLight: true }), 10000);
    assert.equal(f.outcome, 'break');
    assert.ok(Math.abs(f.point.displayM - 5000) < 20);
  });
});

describe('the end of the light the rule still has to find', () => {
  it('an event table with no end marker, the break listed as a plain reflection: Break, FAIL', async () => {
    const { t, f } = await answer(handSor({ lightEndM: 5000, markerM: null, listAtLight: true }), 10000);
    const e = t.events.find((x) => x.source === 'sor' && Math.abs(x.xM - 5000) < 1)!;
    assert.equal(e.type, 'end');
    assert.ok(e.flags.includes('end-of-fiber-per-trace'));
    assert.equal(f.outcome, 'break');
    assert.equal(f.grade?.pass, false);
    assert.equal(f.reachesExpected, false);
  });

  for (const [pulseNs, lightEndM, markerM, dx, n] of [[1000, 9200, 10000, 2, 15000], [10000, 32000, 40000, 4, 20000]]) {
    it(`${pulseNs} ns: light ends at ${lightEndM} m, the marker at ${markerM} m (past the 4 W end tolerance): Break`, async () => {
      const { f } = await answer(handSor({ lightEndM, markerM, pulseNs, dx, n }), markerM);
      assert.equal(f.outcome, 'break');
      assert.ok(f.point.displayM < lightEndM + 50 && f.point.displayM > lightEndM - 4 * pulseNs * 0.102, 'at the light end ' + f.point.displayM);
      assert.equal(f.grade?.pass, false);
    });
  }

  it('a table reflection in the noise between the two ends (none on the samples) does not keep the marker', async () => {
    const { t, f } = await answer(handSor({ lightEndM: 5000, markerM: 10000, extra: [7000] }), 10000);
    assert.ok(t.events.find((e) => Math.abs(e.xM - 7000) < 1)!.flags.includes('beyond-end'));
    assert.equal(f.outcome, 'break');
  });

  it('noise 2 dB higher between the ends, or clipped flat: the marker does not win', async () => {
    for (const o of [{ raiseBetweenDb: 2 }, { clipDb: -45.5 }]) {
      const { t, f } = await answer(handSor({ lightEndM: 5000, markerM: 10000, ...o }), 10000);
      assert.ok(t.endM !== null && Math.abs(t.endM - 5000) < 30, JSON.stringify(o) + ' endM ' + t.endM);
      assert.notEqual(f.outcome, 'reaches_expected', JSON.stringify(o));
      assert.equal(f.reachesExpected, false);
    }
  });
});

describe('deliberate: an OTDR end before the end of the light', () => {
  it('a marker 500 m before the real end of a healthy fiber: the light goes on past it, so the fiber reaches, and the warning says why', async () => {
    const { f } = await answer(handSor({ lightEndM: 10000, markerM: 9500 }), 10000);
    assert.notEqual(f.outcome, 'break');
    assert.equal(f.reachesExpected, true);
    assert.equal(f.continuity, 'reaches');
    assert.ok(f.warnings.some((w) => /^The OTDR's end-of-fiber marker at .* is not where the light ends: the backscatter goes on past it/.test(w)), f.warnings.join(' | '));
  });

  it('a trace that fades into the noise at the OTDR\'s marker: the end of the light, not proof of a break, no PASS', async () => {
    seed = 1;
    const dx = 0.5, n = 40000, y = new Float32Array(n);
    for (let i = 0; i < n; i++) { const bs = -38 - 0.5 * (i * dx) / 1000; y[i] = 5 * Math.log10(10 ** (bs / 5) + 10 ** ((-45 + gauss()) / 5)); }
    for (let i = 0; i < 5; i++) y[i] = 0;
    const bytes = writeSor({
      general: { cableId: 'TEST', fiberId: '1', comment: 'hand-built' }, wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, averagingTimeS: 30, timestamp: 1700000000, spacingM: dx, samplesDb: y,
      events: [{ distanceM: 0, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' }, { distanceM: 10530, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.5, isEnd: true, kind: 'nonreflective' }],
      eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: 10530 },
    });
    const { f } = await answer(bytes, 20000);
    assert.equal(f.outcome, 'end_of_fiber');
    assert.equal(f.reachesExpected, false);
    assert.ok(f.grade === null || f.grade.pass === false, 'never PASS');
  });
});

// ── ISC-39: the ghost and end warnings that bear on the pick are the finding's own

describe('ISC-39: ghost and end-disagreement warnings that bear on the fault pick are in the finding\'s own warnings', () => {
  it('a real connector at a ghost position, that would be the pick without the ghost heuristic: left out, and find_fault and /v1/ask say so', async () => {
    // A -20 dB connector at 3 km puts a ghost position at 2 x 3 km - 0 = 6 km. A real -40 dB connector there, 0.15 dB
    // (the most the heuristic flags as lossless), is flagged possible-ghost; on a fiber that reaches its 10 km it is the
    // largest loss, so without the heuristic it would be the pick (src/tools/service.ts refinePick, the largest loss of
    // 0.15 dB or more). The answer must not hide that it left it out.
    const els = [{ t: 'fiber', len: 3000 }, { t: 'connector', loss: 0.1, refl: -20 }, { t: 'fiber', len: 3000 }, { t: 'connector', loss: 0.15, refl: -40 }, { t: 'fiber', len: 4000 }, { t: 'end', refl: -14.7 }];
    const res: any = BSEngine.simulate({ elements: els }, { lambda: 1550, pulseNs: 100, rangeM: 20000, avgSec: 30, seed: 11 });
    res.timestamp = 1700000000;
    const n = BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, 1550), d = (m: number) => (m * n) / res.settings.ior;
    const table = [{ xM: 0, type: 'front', reflDb: -50, lossDb: null }, { xM: d(3000), type: 'reflective', reflDb: -20, lossDb: 0.1 }, { xM: d(6000), type: 'reflective', reflDb: -40, lossDb: 0.15 }, { xM: d(10000), type: 'end', reflDb: -14.7, lossDb: null }]
      .map((e, i) => ({ id: 'e' + i, source: 'sor', index: i, saturated: false, attBeforeDbPerKm: null, flags: [], ...e })) as TraceEvent[];
    const c = ctx();
    const st = (await analyzeBytes(c, traceToSor(res, table), 'ghost-pick.sor')).stored;
    const g = st.trace.events.find((e) => Math.abs(e.xM - d(6000)) < 3)!;
    assert.ok(g.flags.includes('possible-ghost') && g.flags.some((f) => /^ghost-at 2 x 3,000\.0 m - 0\.0 m$/.test(f)), g.flags.join(','));
    assert.equal(st.trace.launch.detected, false);
    // without the heuristic flag it is the pick
    const plain = { ...st.trace, events: st.trace.events.map((e) => (e === g ? { ...e, flags: e.flags.filter((f) => f !== 'possible-ghost') } : e)) };
    assert.equal(refinePick(c.deps, plain, d(10000))?.fault.event.id, g.id, 'the pick without the ghost heuristic');
    const f = await withUnits('m', () => findFault(c, { traceId: st.id, expectedLengthM: d(10000) }));
    assert.notEqual(f.fault.event.id, g.id, 'left out of the pick');
    const want = new RegExp(`^Left out of the fault pick as a possible ghost \\(an echo between strong reflections\\), and it would be the pick otherwise: ${g.id} at 6,000\\.0 m \\(2 x 3,000\\.0 m - 0\\.0 m\\)\\. An echo leaves the trace at the same level on both sides; if the trace steps down there, it is a real event\\. Shoot again with another range: a ghost moves, a real event stays\\.$`);
    assert.ok(f.warnings.some((w) => want.test(w)), f.warnings.join(' | '));
    assert.notEqual(f.confidence, 'high', 'a warning that bears on the pick lowers the confidence');
    // the deterministic /v1/ask answer carries the finding's warnings
    const a = await withUnits('m', () => deterministicAsk(c, { traceId: st.id, expectedLengthM: d(10000) }));
    assert.ok(a.warnings.some((w) => want.test(w)), a.warnings.join(' | '));
  });

  // The counterexample of 2026-11-28 03:15 (ISA, Decisions): a break answered at high confidence with no warning where the
  // OTDR's end marker and the end the trace shows disagree. Rechecked on aeda128 over 264 hand-built and 378 simulated
  // cases (the marker 12 W before to 12 W past where the light ends, 10 ns to 10 us, reflective and not): none reads
  // high with no warning, and every break lies inside its stated range. These cases hold that: wherever the marker and
  // the trace's own end are further apart than the shot's +/-, a break answer names the disagreement and is not high.
  const DISAGREE = /^The OTDR marked the end at |^The OTDR's end-of-fiber marker at |^No light is seen past |^The answer's position \(.*\) and where this trace shows the light ending \(.*\) are .* apart/;
  type Case = { name: string; make: () => { bytes: Uint8Array; truthM: number; expectedM: number } };
  const cases: Case[] = [];
  for (const [pulseNs, dx, n, lightEndM, expectedM] of [[100, 0.5, 40000, 5000, 10000], [1000, 2, 15000, 9200, 20000]] as const) {
    const W = pulseNs * 0.102;
    for (const k of [-3, -1, 0.5, 1, 2, 4]) for (const listAtLight of [false, true]) {
      cases.push({ name: `hand-built, ${pulseNs} ns, the marker ${k} W from where the light ends${listAtLight ? ', the light\'s end listed' : ''}`, make: () => ({ bytes: handSor({ lightEndM, markerM: lightEndM + k * W, pulseNs, dx, n, listAtLight }), truthM: lightEndM, expectedM }) });
    }
  }
  for (const [pulseNs, refl] of [[100, -35], [1000, -14.7], [300, -55]] as const) {
    for (const k of [-1, 1, 2]) {
      cases.push({
        name: `simulated, ${pulseNs} ns, a ${refl} dB break at 4 km, the marker ${k} W off it`,
        make: () => {
          const res: any = BSEngine.simulate({ elements: [{ t: 'fiber', len: 1500 }, { t: 'connector', loss: 0.3, refl: -45 }, { t: 'fiber', len: 2500 }, { t: 'end', refl }] }, { lambda: 1550, pulseNs, rangeM: 20000, avgSec: 30, seed: 7 });
          res.timestamp = 1700000000;
          const truthM = (4000 * BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, 1550)) / res.settings.ior;
          // the engine's own table (as an OTDR writes it), with its end marker moved k pulse widths off the break
          const evs = engineEvents(BSEngine.analyze(res), 0).map((e) => ({ ...e, flags: [] }));
          evs.find((e) => e.type === 'end')!.xM = truthM + k * BSEngine.pulseWidthM(pulseNs, res.settings.ior);
          return { bytes: traceToSor(res, evs), truthM, expectedM: 1.6 * truthM };
        },
      });
    }
  }

  it(`a break where the OTDR's marker and the trace's end disagree beyond the shot's +/- says so, below high confidence, with the break inside its range (${cases.length} cases)`, async (t) => {
    const c = ctx();
    let disagreeing = 0;
    for (const k0 of cases) {
      const m = k0.make(), k = { ...k0, ...m };
      const st = (await analyzeBytes(c, m.bytes, 'end.sor')).stored;
      const launchM = st.trace.launch.detected ? st.trace.launch.xM ?? 0 : 0;
      const f = await withUnits('m', () => findFault(c, { traceId: st.id, expectedLengthM: k.expectedM - launchM }));
      const marker = (st.trace.sorEvents ?? []).find((e) => e.type === 'end');
      const traced = (st.trace.engineEvents ?? []).find((e) => e.type === 'end');
      assert.equal(f.outcome, 'break', k.name);
      const r = pointRange(f.point) ?? { fromM: f.point.displayM - f.point.plusMinusM, toM: f.point.displayM + f.point.plusMinusM };
      assert.ok(k.truthM >= r.fromM - 1 && k.truthM <= r.toM + 1, `${k.name}: the break at ${k.truthM.toFixed(1)} m is outside ${r.fromM.toFixed(1)} to ${r.toM.toFixed(1)} m`);
      if (!marker || !traced || Math.abs(marker.xM - traced.xM) <= f.point.plusMinusM) continue;
      disagreeing++;
      assert.ok(f.warnings.some((w) => DISAGREE.test(w)), `${k.name}: marker ${marker.xM.toFixed(1)} m, the trace's end ${traced.xM.toFixed(1)} m, +/- ${f.point.plusMinusM.toFixed(1)} m, and no warning says so: ${f.warnings.join(' | ')}`);
      assert.notEqual(f.confidence, 'high', `${k.name}: ${f.warnings.join(' | ')}`);
    }
    t.diagnostic(`${disagreeing} of ${cases.length} cases put the marker and the trace's end further apart than the shot's +/-`);
    // (not vacuous: most cases put the two ends further apart than the +/-)
    assert.ok(disagreeing >= cases.length / 2, `${disagreeing} of ${cases.length} cases disagree beyond the +/-`);
  });
});
