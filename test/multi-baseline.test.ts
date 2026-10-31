/**
 * Baseline comparison (src/multi/baseline.ts): a current shot with a new 1.2 dB event against its
 * acceptance baseline, a break, the sample-level difference, mismatch warnings (pulse, wavelength,
 * launch), loss and reflectance changes at their threshold edges, and a change only the samples show.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';
import { BSEngine } from '../src/engine.js';
import { applyLabels } from '../src/trace/labels.js';
import { compareBaseline } from '../src/multi/baseline.js';
import { simShot } from '../src/multi/sim.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

const noEmDash = (x: unknown) => assert.ok(!JSON.stringify(x).includes(String.fromCharCode(0x2014)), 'no em dash in results');
const W100 = BSEngine.pulseWidthM(100, 1.4682) as number;

// acceptance: 1 km launch, splices at 4,000 and 8,000 m, end at 10,000 m
const BASE = (launch = 1000) => ({ elements: [
  { t: 'fiber', len: launch }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 3000 }, { t: 'splice', loss: 0.08 },
  { t: 'fiber', len: 4000 }, { t: 'splice', loss: 0.1 },
  { t: 'fiber', len: 2000 }, { t: 'end', refl: -14.7 },
] });
/** the same fiber with the 4,000 m section replaced */
const withSection = (els: any[], launch = 1000) => { const l = BASE(launch); l.elements.splice(4, 1, ...els); return l; };
const NEW_BEND = [{ t: 'fiber', len: 1200 }, { t: 'bend', loss: 1.2 }, { t: 'fiber', len: 2800 }];

let cache: { b: ReturnType<typeof simShot>; c: ReturnType<typeof simShot> } | null = null;
const pairNew = () => (cache ??= { b: simShot(BASE(), { lambda: 1550, seed: 11 }), c: simShot(withSection(NEW_BEND), { lambda: 1550, seed: 12 }) });

test('a new 1.2 dB event is the top change and the likely fault; the samples confirm it', () => {
  const { b, c } = pairNew();
  const r = compareBaseline(b.trace, c.trace, { sor: { baseline: b.sor, current: c.sor } });
  assert.equal(r.comparable, true);
  assert.equal(r.warnings.length, 0, r.warnings.join(' | '));
  assert.equal(r.end.verdict, 'same');
  const top = r.topChange!;
  assert.equal(top.kind, 'new-event');
  assert.equal(top.rank, 1);
  assert.equal(top.likelyFault, true);
  assert.ok(Math.abs(top.xM - 5200) <= 2 * W100, `at ${top.xM}`);
  assert.ok(Math.abs(top.fiberM - 4200) <= 2 * W100);
  assert.ok(Math.abs(top.deltaLossDb! - 1.2) <= 0.05, `delta ${top.deltaLossDb}`);
  assert.equal(top.confirmedBySamples, true);
  assert.ok(r.changes.filter((x) => x.likelyFault).length === 1);
  assert.ok(r.changes.every((x) => x === top || x.score < top.score));
  assert.ok(r.unchanged >= 3, 'launch, both splices unchanged');
  // sample-level difference: the step sits at the new event and is its size
  const st = r.difference!.largestStep!;
  assert.ok(Math.abs(st.xM - 5200) <= 2 * W100 + r.difference!.gapM, `step at ${st.xM}`);
  assert.ok(Math.abs(st.stepDb - 1.2) <= 0.1, `step ${st.stepDb}`);
  assert.ok(Math.abs(r.difference!.levelOffsetDb) < 0.1);
  assert.ok(r.steps.some((s) => s.step === 'Likely fault') && r.steps.some((s) => s.step === 'Largest step in the difference'));
  assert.equal(r.thresholds.source, 'named defaults');
  noEmDash(r);
});

test('a break: the fiber is shorter, the top change; baseline events past it are hidden, not gone', () => {
  const b = pairNew().b;
  const k = simShot(withSection([{ t: 'fiber', len: 2000 }, { t: 'break', refl: null }]), { lambda: 1550, seed: 13 });
  const r = compareBaseline(b.trace, k.trace, { sor: { baseline: b.sor, current: k.sor } });
  assert.equal(r.end.verdict, 'shorter');
  assert.equal(r.topChange!.kind, 'fiber-shorter');
  assert.ok(Math.abs(r.topChange!.xM - 6000) <= 2 * W100);
  assert.ok(/broken there/.test(r.topChange!.note));
  assert.ok(r.hiddenPastEnd.some((h) => Math.abs(h.xM - 8000) < 25), 'the 8,000 m splice is hidden past the break');
  assert.ok(!r.changes.some((x) => x.kind === 'gone-event'));
  assert.ok(Math.abs(r.difference!.largestStep!.xM - 6000) <= 2 * W100 + r.difference!.gapM && r.difference!.largestStep!.stepDb > 5);
  assert.equal(r.topChange!.confirmedBySamples, true);
});

test('mismatch warnings: a different pulse still finds the event; a different wavelength compares no losses', () => {
  const b = pairNew().b;
  const c275 = simShot(withSection(NEW_BEND), { lambda: 1550, pulseNs: 275, seed: 14 });
  const r = compareBaseline(b.trace, c275.trace);
  assert.ok(r.warnings.some((w) => /pulse width differs \(100 ns baseline, 275 ns now\)/.test(w)), r.warnings.join(' | '));
  assert.equal(r.topChange!.kind, 'new-event');
  assert.ok(Math.abs(r.topChange!.xM - 5200) <= 2 * (BSEngine.pulseWidthM(275, 1.4682) as number));
  assert.ok(r.alignment.tolerance.baseM > 2 * W100, 'the wider pulse sets the tolerance');
  // a different IOR on the unit: converted, warned, and the event lands where that unit shows it
  const cIor = simShot(withSection(NEW_BEND), { lambda: 1550, seed: 17, ior: 1.47 });
  const rI = compareBaseline(b.trace, cIor.trace);
  assert.ok(rI.warnings.some((w) => /IOR set on the unit differs \(1\.4700 on the current shot, 1\.4682 on the baseline\)/.test(w)), rI.warnings.join(' | '));
  assert.equal(rI.topChange!.kind, 'new-event');
  assert.ok(Math.abs(rI.topChange!.xM - (5200 * 1.4682) / 1.47) <= 2 * W100, `at ${rI.topChange!.xM}`);
  assert.equal(rI.end.verdict, 'same');
  const c1310 = simShot(withSection(NEW_BEND), { lambda: 1310, seed: 15 });
  const r2 = compareBaseline(b.trace, c1310.trace);
  assert.equal(r2.comparable, false);
  assert.ok(r2.warnings.some((w) => /baseline is at 1550 nm and the current shot at 1310 nm/.test(w)));
  assert.ok(!r2.changes.some((x) => x.kind === 'loss-increased' || x.kind === 'loss-decreased' || x.kind === 'reflectance-changed'));
});

test('a different launch cable: aligned on the fiber start, warned, and reported in the current frame', () => {
  const b = pairNew().b;
  const c = simShot(withSection(NEW_BEND, 1500), { lambda: 1550, seed: 16 });
  const r = compareBaseline(b.trace, c.trace);
  assert.ok(r.warnings.some((w) => /launch cables differ by (?:499\.\d|500\.0) m/.test(w)), r.warnings.join(' | '));
  assert.equal(r.topChange!.kind, 'new-event');
  assert.ok(Math.abs(r.topChange!.xM - 5700) <= 2 * W100, 'current frame');
  assert.ok(Math.abs(r.topChange!.fiberM - 4200) <= 2 * W100, 'from the fiber start');
  assert.equal(r.end.verdict, 'same');
});

test('a change neither event table lists is found in the samples', () => {
  const { b, c } = pairNew();
  const bendEv = c.trace.events.find((e) => Math.abs(e.xM - 5200) < 25)!;
  const hidden = applyLabels(c.trace, { [bendEv.id]: 'ghost' });
  const r = compareBaseline(b.trace, hidden, { sor: { baseline: b.sor, current: c.sor } });
  const top = r.topChange!;
  assert.equal(top.kind, 'trace-step');
  assert.ok(Math.abs(top.xM - 5200) <= 2 * W100 + r.difference!.gapM);
  assert.ok(Math.abs(top.deltaLossDb! - 1.2) <= 0.1);
});

// ── exact thresholds on hand-built traces
function ev(id: string, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null = null): TraceEvent {
  return { id, source: 'sor', index: 1, xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: 0.19, flags: [] };
}
function mk(events: TraceEvent[]): AnalyzedTrace {
  return {
    id: 'feedfacefeedface', fileName: 'x.sor', sha256: '', warnings: [], sorEvents: events, engineEvents: [], events, endM: events.find((e) => e.type === 'end')!.xM, totalLossDb: null, noiseFloorDb: -60,
    launch: { detected: true, xM: 1000, note: '' },
    meta: { wavelengthNm: 1550, pulseNs: 100, ior: 1.4682, bscDb: -81.7, rangeM: 20000, spacingM: 1, n: 20000, averages: 1, averagingTimeS: 30, dateIso: '', cableId: 'T', fiberId: '1', locationA: 'Hut', locationB: 'Cab', operator: '', comment: '', supplier: '', mainframe: '', softwareRev: '' },
  };
}

test('loss and reflectance changes at their thresholds; new, gone and minor events', () => {
  const base = mk([ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.1), ev('g', 3800, 'nonreflective', 0.2), ev('s2', 5000, 'nonreflective', 0.1), ev('c', 6000, 'reflective', 0.3, -55), ev('s3', 7000, 'nonreflective', 0.1), ev('s4', 7500, 'nonreflective', 0.1), ev('e', 8000, 'end', null, -14)]);
  const cur = mk([ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.35), ev('m', 4000, 'nonreflective', 0.05), ev('n', 4500, 'nonreflective', 0.12), ev('s2', 5000, 'nonreflective', 0.3), ev('c', 6000, 'reflective', 0.3, -40), ev('s3', 7000, 'nonreflective', 0.1, -45), ev('s4', 7500, 'nonreflective', 0.29), ev('e', 8000, 'end', null, -14)]);
  const r = compareBaseline(base, cur);
  const kind = (x: number) => r.changes.filter((c) => Math.abs(c.xM - x) < 1).map((c) => c.kind);
  assert.deepEqual(kind(3000), ['loss-increased'], '+0.25 dB');
  assert.deepEqual(kind(5000), ['loss-increased'], '+0.20 dB is at the threshold and counts');
  assert.deepEqual(kind(7500), [], '+0.19 dB is under it');
  assert.deepEqual(kind(6000), ['reflectance-changed'], '-55 to -40 dB');
  assert.deepEqual(kind(7000), ['became-reflective']);
  assert.deepEqual(kind(4500), ['new-event'], 'a new 0.12 dB event');
  assert.deepEqual(kind(4000), [], 'a new 0.05 dB event is minor');
  assert.deepEqual(kind(3800), ['gone-event']);
  assert.equal(r.minor, 1);
  assert.equal(r.topChange!.kind, 'reflectance-changed', '15 dB more reflection ranks first');
  assert.equal(r.changes.find((c) => c.kind === 'loss-increased' && Math.abs(c.xM - 3000) < 1)!.work, '0.350 - 0.100 = +0.25 dB (threshold 0.20 dB)');
  const r2 = compareBaseline(base, cur, { lossChangeDb: 0.3 });
  assert.equal(r2.changes.filter((c) => c.kind === 'loss-increased').length, 0, 'an overridden threshold');
  assert.equal(r2.thresholds.source, 'given');
  noEmDash(r);
});
