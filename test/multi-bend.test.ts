/**
 * Two-wavelength bend check (src/multi/bend.ts): a bend that is small at 1310 nm and large at 1550 nm,
 * 1550 vs 1625 nm (passed in the wrong order), a bend seen only at the longer wavelength, a bend the
 * longer trace's event table missed, a bend that kills 1625 nm, distributed bending in a section, the
 * threshold edges, and multimode 850 / 1300 nm, which follows its own rule.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';
import { bendCheck, nearestValue } from '../src/multi/bend.js';
import { simShot } from '../src/multi/sim.js';

const noEmDash = (x: unknown) => assert.ok(!JSON.stringify(x).includes(String.fromCharCode(0x2014)), 'no em dash in results');
const near = <T extends { xM: number }>(list: T[], x: number, tol = 25) => list.filter((e) => Math.abs(e.xM - x) <= tol);

// 1 km launch; splices at 3,500 and 7,500 m; a bend at 5,300 m; the last 1,500 m has extra loss that
// grows with wavelength (distributed bending)
const bendLink = (bend: Record<number, number>) => ({ elements: [
  { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 2500 }, { t: 'splice', loss: 0.08 },
  { t: 'fiber', len: 1800 }, { t: 'bend', loss: bend },
  { t: 'fiber', len: 2200 }, { t: 'splice', loss: 0.06 },
  { t: 'fiber', len: 1500, extraAtt: { 1310: 0.0, 1550: 0.12, 1625: 0.25 } },
  { t: 'end', refl: -14.7 },
] });

test('a bend small at 1310 nm and large at 1550 nm is a macrobend; splices are not', () => {
  const link = bendLink({ 1310: 0.1, 1550: 1.2, 1625: 2.0 });
  const s = simShot(link, { lambda: 1310, seed: 7 });
  const l = simShot(link, { lambda: 1550, seed: 7 });
  const r = bendCheck(s.trace, l.trace, { sor: { short: s.sor, long: l.sor } });
  assert.equal(r.mode, 'singlemode');
  assert.equal(r.comparable, true);
  assert.equal(r.thresholdDb, 0.2);
  const b = near(r.events, 5300)[0];
  assert.ok(b, 'the bend is in the table');
  assert.equal(b.verdict, 'macrobend');
  assert.ok(Math.abs(b.lossShortDb! - 0.1) <= 0.04 && Math.abs(b.lossLongDb! - 1.2) <= 0.05, `${b.lossShortDb} / ${b.lossLongDb}`);
  assert.ok(Math.abs(b.diffDb! - 1.1) <= 0.07 && b.ratio! > 5, `diff ${b.diffDb}, ratio ${b.ratio}`);
  assert.match(b.work, /^1\.\d{3} - 0\.\d{3} = 1\.\d{3} dB; ratio \d+\.\d{2}$/);
  for (const x of [3500, 7500]) assert.equal(near(r.events, x)[0].verdict, 'no-bend', `splice at ${x}`);
  assert.equal(near(r.events, 1000)[0].verdict, 'no-bend', 'launch connector');
  // distributed bending: only the last section is flagged
  const flagged = r.sections.filter((x) => x.flagged);
  assert.equal(flagged.length, 1);
  assert.ok(flagged[0].fromM > 7400 && Math.abs(flagged[0].attLongDbPerKm - 0.31) < 0.02 && flagged[0].excessDbPerKm > 0.1, JSON.stringify(flagged[0]));
  assert.equal(r.end.verdict, 'same');
  assert.equal(r.likely[0].what, 'event');
  assert.ok(Math.abs(r.likely[0].xM - 5300) < 25);
  assert.ok(r.likely.some((x) => x.what === 'section'));
  const urls = r.sources.map((x) => x.url).join(' ');
  assert.ok(/viavisolutions/.test(urls) && /veexinc/.test(urls) && /aflglobal/.test(urls));
  assert.ok(r.steps.some((x) => x.step === 'Bend rule' && /0\.20 dB/.test(x.note)));
  noEmDash(r);
});

test('1550 vs 1625 nm, passed longer first: swapped with a warning, same verdicts', () => {
  const link = bendLink({ 1310: 0.1, 1550: 0.5, 1625: 1.2 });
  const l = simShot(link, { lambda: 1625, seed: 5 });
  const s = simShot(link, { lambda: 1550, seed: 6 });
  const r = bendCheck(l.trace, s.trace);
  assert.equal(r.swapped, true);
  assert.deepEqual(r.wavelengthNm, { short: 1550, long: 1625 });
  assert.ok(r.warnings.some((w) => /passed longer wavelength first/.test(w)));
  const b = near(r.events, 5300)[0];
  assert.equal(b.verdict, 'macrobend');
  assert.ok(Math.abs(b.diffDb! - 0.7) <= 0.07, `diff ${b.diffDb}`);
});

test('a bend seen only at the longer wavelength: compared against 0 dB, or measured when the file is given', () => {
  const link = bendLink({ 1310: 0, 1550: 0.6, 1625: 1.0 });
  const s = simShot(link, { lambda: 1310, seed: 9 });
  const l = simShot(link, { lambda: 1550, seed: 9 });
  assert.equal(near(s.trace.events, 5300).length, 0, 'no event at 1310 nm');
  const r0 = bendCheck(s.trace, l.trace);
  const b0 = near(r0.events, 5300)[0];
  assert.equal(b0.longOnly, true);
  assert.equal(b0.shortValue, 'assumed-zero');
  assert.equal(b0.lossShortDb, 0);
  assert.equal(b0.verdict, 'macrobend');
  const r = bendCheck(s.trace, l.trace, { sor: { short: s.sor } });
  const b = near(r.events, 5300)[0];
  assert.equal(b.shortValue, 'measured');
  assert.ok(Math.abs(b.lossShortDb!) <= 0.03, `measured at 1310: ${b.lossShortDb}`);
  assert.equal(b.verdict, 'macrobend');
});

test('a bend the longer trace\'s event table missed is still found from its samples', () => {
  // (with this seed the engine's event detection does not list the 0.9 dB step at 1550 nm)
  const link = bendLink({ 1310: 0.08, 1550: 0.9, 1625: 1.6 });
  const s = simShot(link, { lambda: 1310, seed: 7 });
  const l = simShot(link, { lambda: 1550, seed: 8 });
  const r = bendCheck(s.trace, l.trace, { sor: { short: s.sor, long: l.sor } });
  const b = near(r.events, 5300)[0];
  assert.equal(b.verdict, 'macrobend');
  assert.ok(Math.abs(b.diffDb! - 0.82) <= 0.06, `diff ${b.diffDb}`);
});

test('a bend that kills 1625 nm: the longer trace ends early there', () => {
  const link = { elements: [
    { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
    { t: 'fiber', len: 4000 }, { t: 'bend', loss: { 1310: 0.1, 1550: 2.5, 1625: 30 } },
    { t: 'fiber', len: 4000 }, { t: 'end', refl: -14.7 },
  ] };
  const s = simShot(link, { lambda: 1550, seed: 21 });
  const l = simShot(link, { lambda: 1625, seed: 22 });
  const r = bendCheck(s.trace, l.trace);
  assert.equal(r.end.verdict, 'long-ends-early');
  assert.ok(Math.abs(r.end.longEndM! - 5000) < 25 && Math.abs(r.end.shortEndM! - 9000) < 25);
  assert.equal(r.likely[0].what, 'end-at-long');
  assert.ok(/1625 nm trace ends at (?:4,999|5,000)\.\d m/.test(r.end.note) && /2\.50 dB at (?:4,999|5,000)\.\d m/.test(r.end.note), r.end.note);
});

test('the same wavelength twice is not a bend check', () => {
  const link = bendLink({ 1310: 0.1, 1550: 1.2 });
  const a = simShot(link, { lambda: 1550, seed: 1 });
  const b = simShot(link, { lambda: 1550, seed: 2 });
  const r = bendCheck(a.trace, b.trace);
  assert.equal(r.comparable, false);
  assert.ok(r.warnings.some((w) => /Both traces are at 1550 nm/.test(w)));
  assert.ok(r.events.every((e) => e.verdict === 'not-comparable'));
});

// ── hand-built traces for exact edges and multimode (the engine simulates singlemode only)
function ev(id: string, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null, att: number): TraceEvent {
  return { id, source: 'sor', index: 1, xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: att, flags: [] };
}
function mk(lambda: number, events: TraceEvent[], o: { ior: number; pulseNs: number }): AnalyzedTrace {
  return {
    id: '1234abcd1234abcd', fileName: 'x.sor', sha256: '', warnings: [], sorEvents: events, engineEvents: [], events, endM: events.find((e) => e.type === 'end')!.xM, totalLossDb: null, noiseFloorDb: -50,
    launch: { detected: true, xM: 100, note: '' },
    meta: { wavelengthNm: lambda, pulseNs: o.pulseNs, ior: o.ior, bscDb: -68, rangeM: 5000, spacingM: 0.25, n: 20000, averages: 1, averagingTimeS: 15, dateIso: '', cableId: 'T1', fiberId: '3', locationA: 'MDF', locationB: 'IDF', operator: '', comment: '', supplier: '', mainframe: '', softwareRev: '' },
  };
}

test('singlemode threshold edges: 0.20 dB is a bend, 0.19 dB is not; at a connector it is a bend at the connector', () => {
  const sm = (lambda: number, l: number[]) => mk(lambda, [ev('l', 100, 'launch', 0.3, -50, 0.3), ev('a', 1000, 'nonreflective', l[0], null, 0.33), ev('b', 2000, 'nonreflective', l[1], null, 0.33), ev('c', 3000, 'reflective', l[2], -48, 0.33), ev('e', 4000, 'end', null, -14, 0.33)], { ior: 1.4682, pulseNs: 30 });
  const r = bendCheck(sm(1310, [0.25, 0.25, 0.3]), sm(1550, [0.45, 0.44, 0.6]));
  assert.equal(near(r.events, 1000, 1)[0].verdict, 'macrobend', '0.45 - 0.25 = 0.20 dB');
  assert.equal(near(r.events, 2000, 1)[0].verdict, 'no-bend', '0.44 - 0.25 = 0.19 dB');
  assert.equal(near(r.events, 3000, 1)[0].verdict, 'bend-at-connector');
  const r2 = bendCheck(sm(1310, [0.25, 0.25, 0.3]), sm(1550, [0.45, 0.44, 0.6]), { thresholdDb: 0.19 });
  assert.equal(near(r2.events, 2000, 1)[0].verdict, 'macrobend', 'the threshold is overridable');
  assert.equal(r2.thresholdSource, 'given');
});

test('multimode 850 / 1300 nm: its own threshold, "bend possible", mode fill, and the multimode attenuation ratio', () => {
  // attenuation 3.0 dB/km at 850 nm; at 1300 nm 1.0 dB/km, except 1.5 dB/km on the last section
  const at850 = mk(850, [ev('l', 100, 'launch', 0.3, -40, 3), ev('c', 300, 'reflective', 0.75, -40, 3), ev('s', 1000, 'nonreflective', 0.1, null, 3), ev('b', 1700, 'nonreflective', 0.2, null, 3), ev('e', 2400, 'end', null, -14, 3)], { ior: 1.496, pulseNs: 10 });
  const at1300 = mk(1300, [ev('l', 100, 'launch', 0.3, -40, 1), ev('c', 300, 'reflective', 0.35, -40, 1), ev('s', 1000, 'nonreflective', 0.35, null, 1), ev('b', 1700, 'nonreflective', 0.7, null, 1), ev('e', 2400, 'end', null, -14, 1.5)], { ior: 1.491, pulseNs: 10 });
  const r = bendCheck(at850, at1300);
  assert.equal(r.mode, 'multimode');
  assert.equal(r.thresholdDb, 0.3);
  assert.ok(r.warnings.some((w) => /singlemode two-wavelength bend rule does not carry over/.test(w)));
  const c = near(r.events, 300, 1)[0], s = near(r.events, 1000, 1)[0], b = near(r.events, 1700, 1)[0];
  assert.equal(c.verdict, 'higher-at-short');
  assert.ok(/mode fill/.test(c.note));
  assert.equal(s.verdict, 'no-bend', '0.25 dB more at 1300 nm is under the 0.3 dB multimode default (the singlemode rule would call it)');
  assert.equal(b.verdict, 'bend-possible');
  // expected 1300 attenuation = 3.0 x 0.6 / 2.3 = 0.78 dB/km: 1.0 is within +0.3, 1.5 is not
  const last = r.sections.find((x) => x.fromM === 1700)!;
  assert.ok(Math.abs(last.expectedLongDbPerKm - (3 * 0.6) / 2.3) < 1e-9 && last.flagged);
  assert.ok(r.sections.filter((x) => x.fromM < 1700).every((x) => !x.flagged));
  const urls = r.sources.map((x) => x.url).join(' ');
  assert.ok(/PI-1468/.test(urls) && /flukenetworks/.test(urls));
  const sm = bendCheck(at850, at1300, { thresholdDb: 0.2 });
  assert.equal(near(sm.events, 1000, 1)[0].verdict, 'bend-possible');
  noEmDash(r);
});

test('a multimode and a singlemode wavelength are not compared', () => {
  const a = mk(850, [ev('l', 100, 'launch', 0.3, -40, 3), ev('e', 2400, 'end', null, -14, 3)], { ior: 1.496, pulseNs: 10 });
  const b = mk(1550, [ev('l', 100, 'launch', 0.3, -40, 0.2), ev('e', 2400, 'end', null, -14, 0.2)], { ior: 1.4682, pulseNs: 10 });
  const r = bendCheck(a, b);
  assert.equal(r.comparable, false);
  assert.ok(r.warnings.some((w) => /a multimode and a singlemode wavelength/.test(w)));
});

test('nearestValue: the closest value, the first of equal ones, undefined for an empty list', () => {
  assert.equal(nearestValue([], 1550), undefined);
  assert.equal(nearestValue([1310], 1550), 1310);
  assert.equal(nearestValue([1310, 1550, 1625], 1551), 1550);
  assert.equal(nearestValue([1310, 1550, 1625], 1600), 1625);
  assert.equal(nearestValue([850, 1300], 1310), 1300);
  assert.equal(nearestValue([1500, 1600], 1550), 1500, 'a tie keeps the first');
});
