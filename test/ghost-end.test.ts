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
import { describeEvent, findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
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
  const shots: Array<{ name: string; connM: number; breakM: number; refl: number; pulseNs: number; seed: number }> = [];
  for (const seed of [5, 9, 3]) shots.push({ name: `break at 2 x connector, 100 ns, seed ${seed}`, connM: 2500, breakM: 5000, refl: -35, pulseNs: 100, seed });
  for (const pulseNs of [1000, 10000]) shots.push({ name: `break at 2 x connector, ${pulseNs} ns (tolerance about ${pulseNs / 5} m)`, connM: 2500, breakM: 5000, refl: -35, pulseNs, seed: 5 });
  shots.push({ name: 'control: break off the ghost position', connM: 2500, breakM: 5300, refl: -35, pulseNs: 100, seed: 5 });
  shots.push({ name: 'control: a weak connector makes no ghost source', connM: 2500, breakM: 5000, refl: -55, pulseNs: 100, seed: 5 });

  for (const s of shots) {
    it(s.name + ': Break, FAIL, the end is not a ghost', async () => {
      const shot = simShot(breakLink(s.connM, s.breakM, s.refl), { lambda: 1550, pulseNs: s.pulseNs, seed: s.seed, rangeM: 20000 });
      const W = BSEngine.pulseWidthM(s.pulseNs, shot.trace.meta.ior);
      const end = shot.trace.events.find((e) => e.type === 'end')!;
      assert.ok(end && Math.abs(end.xM - s.breakM) <= Math.max(W, 10), `end at ${end?.xM}`);
      assert.ok(!end.flags.includes('possible-ghost'), 'where the light ends is never flagged a ghost: ' + end.flags.join(','));
      const c = ctx();
      const id = await load(c, shot.bytes);
      const f = await findFault(c, { traceId: id, expectedLengthM: 10000 });
      assert.equal(f.outcome, 'break');
      assert.equal(f.point.event.type, 'end');
      assert.ok(Math.abs(f.point.displayM - s.breakM) <= Math.max(W, 10), `picked ${f.point.displayM}`);
      assert.equal(f.grade?.pass, false, 'a broken fiber never grades PASS');
      const a = await deterministicAsk(c, { traceId: id, expectedLengthM: 10000 });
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

/** 0.5 m samples, 0.2 dB/km backscatter to lightEndM, then noise around -45 dB; the event table puts the end at markerM. */
function markerSor(lightEndM: number, markerM: number): Uint8Array {
  seed = 1;
  const n = 40000, dx = 0.5, y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i * dx;
    y[i] = x <= lightEndM ? -5 - 0.2 * x / 1000 + 0.01 * gauss() : -45 + gauss();
  }
  for (let i = 0; i < 5; i++) y[i] = 0;
  return writeSor({
    general: { cableId: 'TEST', fiberId: '1', comment: 'hand-built' },
    wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, averagingTimeS: 30, timestamp: 1700000000, spacingM: dx, samplesDb: y,
    events: [
      { distanceM: 0, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' },
      { distanceM: markerM, spliceLossDb: 0, reflectanceDb: -30, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' },
    ],
    eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: markerM },
  });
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
