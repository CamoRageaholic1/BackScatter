/**
 * Alignment core (src/multi/align.ts) on hand-built traces, where every position is known exactly:
 * same-direction shift estimation, launch differences, the opposite-direction L - x mapping with launch
 * and receive cables, the length cross-check, IOR conversion, labeled launches and tolerance edges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';
import { BSEngine } from '../src/engine.js';
import { applyLabels } from '../src/trace/labels.js';
import { alignTraces, mapToA, mapToB } from '../src/multi/align.js';

function ev(id: string, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null = null): TraceEvent {
  return { id, source: 'sor', index: 1, xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: 0.19, flags: ['confirmed-by-engine'] };
}
function mk(events: TraceEvent[], o: { launchM?: number | null; lambda?: number; pulseNs?: number; ior?: number; spacingM?: number; fiberId?: string; locA?: string; locB?: string } = {}): AnalyzedTrace {
  const end = events.find((e) => e.type === 'end');
  const launchM = o.launchM === undefined ? null : o.launchM;
  return {
    id: 'ab12cd34ef56ab78', fileName: 'x.sor', sha256: '', warnings: [], sorEvents: events, engineEvents: [], events, endM: end ? end.xM : null, totalLossDb: null, noiseFloorDb: -60,
    launch: { detected: launchM !== null, xM: launchM, note: '' },
    meta: { wavelengthNm: o.lambda ?? 1550, pulseNs: o.pulseNs ?? 100, ior: o.ior ?? 1.4682, bscDb: -81.7, rangeM: 20000, spacingM: o.spacingM ?? 1, n: 20000, averages: 1, averagingTimeS: 30, dateIso: '',
      cableId: 'NF-T1', fiberId: o.fiberId ?? '7', locationA: o.locA ?? 'Hut', locationB: o.locB ?? 'Cabinet', operator: '', comment: '', supplier: '', mainframe: '', softwareRev: '' },
  };
}
const W100 = BSEngine.pulseWidthM(100, 1.4682) as number;
const noEmDash = (x: unknown) => assert.ok(!JSON.stringify(x).includes(String.fromCharCode(0x2014)), 'no em dash in results');

test('same direction: the launch difference and a small shift estimated from the events', () => {
  const a = mk([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.1), ev('s2', 5000, 'nonreflective', 0.08), ev('e', 8000, 'end', null, -14)], { launchM: 1000 });
  // B: a 1,500 m launch cable, and every event another 6.5 m further (a jumper)
  const sh = 500 + 6.5;
  const b = mk([ev('f', 0, 'front', null, -50), ev('l', 1500, 'launch', 0.3, -50), ev('s1', 3000 + sh, 'nonreflective', 0.1), ev('s2', 5000 + sh, 'nonreflective', 0.08), ev('e', 8000 + sh, 'end', null, -14)], { launchM: 1500 });
  const al = alignTraces(a, b, 'same');
  assert.equal(al.matched, 4, 'launch, both splices and the end matched');
  assert.equal(al.onlyA + al.onlyB, 0);
  assert.ok(Math.abs(al.map.c - -(sh)) < 1e-6 && Math.abs(al.shiftM - -6.5) < 1e-6, `shift ${al.shiftM}, c ${al.map.c}`);
  for (const p of al.pairs) {
    assert.equal(p.a!.id, p.b!.id);
    // the launch connector did not move with the rest (a 6.5 m jumper after it): it keeps its 6.5 m
    assert.ok(Math.abs(p.deltaM! - (p.a!.id === 'l' ? 6.5 : 0)) < 1e-6, `${p.a!.id} delta ${p.deltaM}`);
  }
  assert.ok(al.warnings.some((w) => /launch cables differ by (?:499\.\d|500\.0) m/.test(w)));
  assert.ok(al.steps.some((s) => /Shift found from the events/.test(s.step)));
  noEmDash(al);
});

test('same direction: one launch undetected, the events decide the offset', () => {
  const evs = (d: number) => [ev('f', 0, 'front', null, -50), ev('l', 1000 + d, 'reflective', 0.3, -50), ev('s1', 3000 + d, 'nonreflective', 0.1), ev('s2', 5000 + d, 'nonreflective', 0.2), ev('e', 8000 + d, 'end', null, -14)];
  const a = mk(evs(0).map((e) => (e.id === 'l' ? { ...e, type: 'launch' as const } : e)), { launchM: 1000 });
  const b = mk(evs(4), { launchM: null });
  const al = alignTraces(a, b, 'same');
  assert.equal(al.matched, 4);
  assert.ok(Math.abs(al.map.c - -4) < 1e-6, 'undetected launch: aligned on the events, not the 1 km launch difference');
  assert.ok(al.warnings.some((w) => /Only one of the two shots has a detected launch/.test(w)));
});

test('opposite directions: B->A positions map to L - x with launch cables at both ends', () => {
  // A->B: 1,000 m launch; fiber 7,000 m; no receive cable (the trace ends at the B connector)
  const ab = mk([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.1), ev('s2', 5000, 'nonreflective', 0.2), ev('e', 8000, 'end', null, -14)], { launchM: 1000 });
  // B->A: 500 m launch; the same splices at 500 + (8000 - x)
  const ba = mk([ev('f', 0, 'front', null, -50), ev('l', 500, 'launch', 0.25, -50), ev('s2', 3500, 'nonreflective', 0.2), ev('s1', 5500, 'nonreflective', 0.1), ev('e', 7500, 'end', null, -14)], { launchM: 500, locA: 'Cabinet', locB: 'Hut' });
  const al = alignTraces(ab, ba, 'opposite');
  assert.equal(al.length!.fromAM, 7000);
  assert.equal(al.length!.fromBM, 7000);
  assert.equal(al.length!.agree, true);
  assert.equal(al.length!.usedM, 7000);
  assert.equal(al.matched, 4);
  const byA = new Map(al.pairs.map((p) => [p.a?.id, p.b?.id]));
  assert.equal(byA.get('s1'), 's1');
  assert.equal(byA.get('s2'), 's2');
  assert.equal(byA.get('l'), 'e', 'the A connector is the end of the B->A trace');
  assert.equal(byA.get('e'), 'l', 'the B connector is the launch end of the B->A trace');
  // x_AB = 1000 + 7000 - (x_BA - 500)
  assert.ok(Math.abs(mapToA(al.map, 3500) - 5000) < 1e-9 && Math.abs(mapToB(al.map, 3000) - 5500) < 1e-9);
  assert.ok(al.steps.some((s) => /x_AB = 1,000\.0 m \+ L - \(x_BA - 500\.0 m\)/.test(s.note)));
  assert.equal(al.warnings.length, 0, al.warnings.join(' | '));
  noEmDash(al);
});

test('opposite directions: a receive cable is found from the other shot\'s launch length', () => {
  const ab = mk([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.1), ev('s2', 5000, 'nonreflective', 0.2), ev('r', 8000, 'reflective', 0.4, -50), ev('e', 9000, 'end', null, -14)], { launchM: 1000 });
  const ba = mk([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.4, -50), ev('s2', 4000, 'nonreflective', 0.2), ev('s1', 6000, 'nonreflective', 0.1), ev('r', 8000, 'reflective', 0.3, -50), ev('e', 9000, 'end', null, -14)], { launchM: 1000, locA: 'Cabinet', locB: 'Hut' });
  const al = alignTraces(ab, ba, 'opposite');
  assert.equal(al.a.endHow, 'receive-matched');
  assert.equal(al.a.endEventId, 'r');
  assert.equal(al.b.endHow, 'receive-matched');
  assert.equal(al.length!.fromAM, 7000);
  assert.equal(al.matched, 4, 'the receive cable ends are not part of the fiber');
  assert.ok(!al.pairs.some((p) => p.a?.id === 'e' || p.b?.id === 'e'));
  // a given receive length wins over the match
  const al2 = alignTraces(ab, ba, 'opposite', { receiveM: { a: 1000, b: 1000 } });
  assert.equal(al2.a.endHow, 'receive-given');
  assert.equal(al2.length!.fromBM, 7000);
});

test('opposite directions: lengths from the two ends that disagree are warned', () => {
  const ab = mk([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.1), ev('e', 8000, 'end', null, -14)], { launchM: 1000 });
  const ba = mk([ev('f', 0, 'front', null, -50), ev('l', 500, 'launch', 0.3, -50), ev('s1', 5600, 'nonreflective', 0.1), ev('e', 7600, 'end', null, -14)], { launchM: 500, locA: 'Cabinet', locB: 'Hut' });
  const al = alignTraces(ab, ba, 'opposite');
  assert.equal(al.length!.agree, false);
  assert.ok(Math.abs(al.length!.differenceM! - -100) < 1e-9);
  assert.ok(al.warnings.some((w) => /differ by 100\.0 m, more than the 21\.\d m tolerance/.test(w)), al.warnings.join(' | '));
});

test('opposite directions: both files from the same end are warned', () => {
  const t = mk([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.1), ev('e', 8000, 'end', null, -14)], { launchM: 1000 });
  const al = alignTraces(t, t, 'opposite');
  assert.ok(al.warnings.some((w) => /same A and B locations/.test(w)));
  const other = mk(t.events, { launchM: 1000, fiberId: '8' });
  assert.ok(alignTraces(t, other, 'same').warnings.some((w) => /fiber id in the two files differ/.test(w)));
});

test('matching tolerance: max(2 W, 5 m, 2 dx) plus 0.01 % of distance, both edges', () => {
  const base = (d: number) => [ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.1), ev('s2', 5000 + d, 'nonreflective', 0.2), ev('e', 8000, 'end', null, -14)];
  const a = mk(base(0), { launchM: 1000 });
  const tol5000 = 2 * W100 + 1e-4 * 5000; // 20.42 + 0.50
  const inside = alignTraces(a, mk(base(tol5000 - 0.1), { launchM: 1000 }), 'same');
  assert.ok(Math.abs(inside.tolerance.baseM - 2 * W100) < 1e-9);
  assert.equal(inside.matched, 4, `${(tol5000 - 0.1).toFixed(2)} m apart: the same event`);
  const outside = alignTraces(a, mk(base(tol5000 + 0.1), { launchM: 1000 }), 'same');
  assert.equal(outside.matched, 3, `${(tol5000 + 0.1).toFixed(2)} m apart: two events`);
  assert.equal(outside.onlyA, 1);
  assert.equal(outside.onlyB, 1);
  const given = alignTraces(a, mk(base(25), { launchM: 1000 }), 'same', { tolM: 30 });
  assert.equal(given.matched, 4, 'a given tolerance widens the match');
  // the wider pulse sets the tolerance
  const wide = alignTraces(a, mk(base(0), { launchM: 1000, pulseNs: 1000 }), 'same');
  assert.ok(Math.abs(wide.tolerance.baseM - 2 * (BSEngine.pulseWidthM(1000, 1.4682) as number)) < 1e-9);
});

test('IOR conversion at the same wavelength; none across wavelengths', () => {
  const pos = [0, 1000, 3000, 5000, 8000];
  const types: TraceEvent['type'][] = ['front', 'launch', 'nonreflective', 'nonreflective', 'end'];
  const mkAt = (scale: number, o: { ior: number; lambda?: number }) => mk(pos.map((x, i) => ev(`e${i}`, x * scale, types[i], i === 0 || i === 4 ? null : 0.1, i < 2 ? -50 : null)), { launchM: 1000 * scale, ...o });
  const a = mkAt(1, { ior: 1.4682 });
  const b = mkAt(1.4682 / 1.47, { ior: 1.47 }); // the same optical path shown with a higher IOR
  const al = alignTraces(a, b, 'same');
  assert.ok(Math.abs(al.scale - 1.47 / 1.4682) < 1e-12);
  assert.equal(al.matched, 4);
  for (const p of al.pairs) assert.ok(Math.abs(p.deltaM!) < 1e-6, 'converted positions coincide');
  assert.ok(al.warnings.some((w) => /IOR set on the unit differs/.test(w)));
  const c = mkAt(1, { ior: 1.4676, lambda: 1310 });
  const al2 = alignTraces(c, a, 'same');
  assert.equal(al2.scale, 1, 'different wavelengths: per-wavelength IORs, not converted');
  assert.ok(al2.tolerance.rel === 5e-4);
});

test('a labeled launch is the fiber start; labeled ghosts are left out', () => {
  const raw = mk([ev('f', 0, 'front', null, -50), ev('eng-2', 1000, 'reflective', 0.3, -50), ev('eng-3', 2000, 'reflective', 0.2, -60), ev('s1', 3000, 'nonreflective', 0.1), ev('e', 8000, 'end', null, -14)], { launchM: null });
  const a = applyLabels(raw, { 'eng-2': 'launch', 'eng-3': 'ghost' });
  const b = mk([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.3, -50), ev('s1', 3000, 'nonreflective', 0.1), ev('e', 8000, 'end', null, -14)], { launchM: 1000 });
  const al = alignTraces(a, b, 'same');
  assert.equal(al.a.startHow, 'labeled');
  assert.equal(al.a.startEventId, 'eng-2');
  assert.equal(al.a.startM, 1000);
  assert.ok(!al.pairs.some((p) => p.a?.id === 'eng-3'), 'the ghost is not matched');
  assert.equal(al.matched, 3);
});

test('no em dash character in the multi-trace code, tests or doc', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const files = [
    ...readdirSync(join(root, 'src', 'multi')).filter((f) => f.endsWith('.ts')).map((f) => join(root, 'src', 'multi', f)),
    ...readdirSync(join(root, 'test')).filter((f) => /^multi-.*\.test\.ts$/.test(f)).map((f) => join(root, 'test', f)),
    join(root, 'docs', 'multi-trace.md'),
  ];
  assert.ok(files.length >= 14, `${files.length} files`);
  for (const f of files) assert.ok(!readFileSync(f, 'utf8').includes(String.fromCharCode(0x2014)), `${f} has an em dash`);
});
