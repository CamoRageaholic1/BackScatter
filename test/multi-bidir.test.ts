/**
 * Bidirectional average (src/multi/bidir.ts) on simulated shots with known truth: a splice between two
 * fiber types reads as a gain from one end and an exaggerated loss from the other and averages to the
 * true loss; launch / receive cables; events seen from one end only (dead zone, a labeled ghost, a
 * forced measurement at the mapped position); wavelength and multimode warnings.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';
import { applyLabels } from '../src/trace/labels.js';
import { bidirectional } from '../src/multi/bidir.js';
import { simShot, reverseLink } from '../src/multi/sim.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

const noEmDash = (x: unknown) => assert.ok(!JSON.stringify(x).includes(String.fromCharCode(0x2014)), 'no em dash in results');
const near = <T extends { xM: number }>(list: T[], x: number, tol = 25) => list.filter((e) => Math.abs(e.xM - x) <= tol);

// A 1 km launch box at A, a 1 km receive box at B (the same boxes serve both shots). The fiber under
// test: 3,000 m G.652.D, a 0.10 dB splice into G.655 (backscatter 1.1 dB higher at 1550 nm), 2,500 m,
// a 0.05 dB splice, 2,000 m G.655, then the 0.40 dB B connector into the G.652.D receive cable.
const GAINER_LINK = { elements: [
  { t: 'fiber', len: 1000, type: 'G652D', label: 'launch box' },
  { t: 'connector', loss: 0.3, refl: -50, label: 'A connector' },
  { t: 'fiber', len: 3000, type: 'G652D' },
  { t: 'splice', loss: 0.1, label: 'SC-1 G.652.D to G.655' },
  { t: 'fiber', len: 2500, type: 'G655' },
  { t: 'splice', loss: 0.05, label: 'SC-2' },
  { t: 'fiber', len: 2000, type: 'G655' },
  { t: 'connector', loss: 0.4, refl: -50, label: 'B connector' },
  { t: 'fiber', len: 1000, type: 'G652D', label: 'receive box' },
  { t: 'end', refl: -14.7 },
] };

let pair: { ab: ReturnType<typeof simShot>; ba: ReturnType<typeof simShot> } | null = null;
const gainerPair = () => (pair ??= {
  ab: simShot(GAINER_LINK, { lambda: 1550, seed: 3 }, { locationA: 'Hut', locationB: 'Cabinet' }),
  ba: simShot(reverseLink(GAINER_LINK), { lambda: 1550, seed: 4 }, { locationA: 'Cabinet', locationB: 'Hut' }),
});

test('dissimilar-fiber splice: a gainer from A, an exaggerated loss from B, the average is the true loss', () => {
  const { ab, ba } = gainerPair();
  // the engine's truth: one-way apparent losses at the splice are 0.10 -/+ 0.55 dB
  const tAb = ab.truth.find((e) => e.kind === 'splice' && Math.abs(e.x - 4000) < 5)!;
  const tBa = ba.truth.find((e) => e.kind === 'splice' && Math.abs(e.x - 5505.5) < 5)!;
  assert.ok(tAb.apparent! < -0.4 && tBa.apparent! > 0.6, `truth apparent ${tAb.apparent} / ${tBa.apparent}`);

  const r = bidirectional(ab.trace, ba.trace, { sor: { ab: ab.sor, ba: ba.sor } });
  assert.equal(r.valid, true);
  assert.equal(r.averaging, 'true-loss');
  assert.equal(r.warnings.length, 0, r.warnings.join(' | '));
  // fiber length from both ends: 3,000 m + 4,500 m of G.655 shown at the G.652.D IOR
  const trueLen = 3000 + (4500 * 1.47) / 1.4682;
  assert.equal(r.length.agree, true);
  assert.ok(Math.abs(r.length.fromAM! - trueLen) < 3 && Math.abs(r.length.fromBM! - trueLen) < 3, `${r.length.fromAM} / ${r.length.fromBM} vs ${trueLen}`);
  assert.ok(Math.abs(r.length.differenceM!) <= r.length.toleranceM!);

  const sp = near(r.events, 4000)[0];
  assert.ok(sp, 'the splice is in the table');
  assert.equal(sp.place, 'event');
  assert.ok(sp.lossAbDb! < -0.3, `gainer from A: ${sp.lossAbDb}`);
  assert.ok(sp.lossBaDb! > 0.5, `exaggerated from B: ${sp.lossBaDb}`);
  assert.ok(Math.abs(sp.lossAbDb! - tAb.apparent!) < 0.05 && Math.abs(sp.lossBaDb! - tBa.apparent!) < 0.05, 'one-way readings match the engine truth');
  assert.ok(Math.abs(sp.lossDb! - 0.1) <= 0.03, `average ${sp.lossDb} vs true 0.10`);
  assert.equal(sp.lossDb, (sp.lossAbDb! + sp.lossBaDb!) / 2);
  assert.ok(sp.flags.includes('gainer-from-a') && sp.flags.includes('gainer-resolved') && sp.flags.includes('mfd-mismatch'), sp.flags.join(','));
  assert.ok(Math.abs(sp.mfdRatio! - Math.pow(10, (sp.lossAbDb! - sp.lossBaDb!) / 20)) < 1e-12 && sp.mfdRatio! < 0.95, 'smaller mode field toward B');
  assert.ok(sp.backscatterStepDb! > 0.9, 'the fiber toward B scatters about 1.1 dB more');
  assert.match(sp.work, /^\(-0\.\d{3} \+ 0\.\d{3}\) \/ 2 = 0\.\d{3} dB$/);
  assert.ok(r.mfdNotes.some((n) => /mode field ratio MFD_B \/ MFD_A of about 0\.8/.test(n)));

  // the fiber ends: launch and receive connectors, each read from both ends (receive boxes found)
  assert.equal(r.alignment.a.endHow, 'receive-matched');
  assert.equal(r.alignment.b.endHow, 'receive-matched');
  const aConn = r.events.find((e) => e.place === 'a-connector')!;
  const bConn = r.events.find((e) => e.place === 'b-connector')!;
  assert.ok(Math.abs(aConn.lossDb! - 0.3) <= 0.03, `A connector ${aConn.lossDb}`);
  assert.ok(bConn.lossAbDb! > 0.8 && bConn.lossBaDb! < 0, 'G.655 into G.652.D at the B connector: exaggerated from A, gainer from B');
  assert.ok(Math.abs(bConn.lossDb! - 0.4) <= 0.03, `B connector ${bConn.lossDb}`);
  assert.ok(r.summary.gainersResolved >= 2);
  // every event of the fiber is in the table once, averaged (SC-2 measured at its mapped place if a shot missed it)
  const sc2 = near(r.events, 6503)[0];
  assert.ok(sc2 && Math.abs(sc2.lossDb! - 0.05) <= 0.04, `SC-2 ${sc2?.lossDb}`);
  assert.equal(r.summary.averaged, r.events.length);
  assert.ok(Math.abs(r.summary.eventLossSumDb!.average! - 0.85) <= 0.08, `sum ${r.summary.eventLossSumDb!.average}`);

  assert.ok(r.steps.some((s) => s.step === 'Averaging rule' && /\(loss A->B \+ loss B->A\) \/ 2/.test(s.note)));
  assert.ok(r.steps.some((s) => s.step === 'Fiber length from A') && r.steps.some((s) => s.step === 'Length difference between the two ends'));
  const urls = r.sources.map((s) => s.url).join(' ');
  assert.ok(/commscope\.com/.test(urls) && /AN3060/.test(urls) && /exfo_anote043/.test(urls));
  noEmDash(r);
});

test('different wavelengths from the two ends: warned, and nothing is averaged', () => {
  const ab = gainerPair().ab;
  const ba1310 = simShot(reverseLink(GAINER_LINK), { lambda: 1310, seed: 4 }, { locationA: 'Cabinet', locationB: 'Hut' });
  const r = bidirectional(ab.trace, ba1310.trace);
  assert.equal(r.valid, false);
  assert.equal(r.averaging, 'invalid-wavelengths');
  assert.ok(r.warnings.some((w) => /different wavelengths \(1550 nm from A, 1310 nm from B\)/.test(w)));
  assert.ok(r.events.length >= 3, 'positions still line up');
  assert.ok(r.events.every((e) => e.lossDb === null));
  assert.equal(r.summary.eventLossSumDb!.average, null);
});

test('an event seen from one end only: in the dead zone of the other end, and the neighbour that swallowed it', () => {
  // a 0.25 dB splice 60 m before the B connector: a 1,000 ns shot from B cannot see it
  const link = { elements: [
    { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
    { t: 'fiber', len: 4000 }, { t: 'splice', loss: 0.2 },
    { t: 'fiber', len: 2940 }, { t: 'splice', loss: 0.25 },
    { t: 'fiber', len: 60 }, { t: 'connector', loss: 0.35, refl: -50 },
    { t: 'fiber', len: 1000 }, { t: 'end', refl: -14.7 },
  ] };
  const ab = simShot(link, { lambda: 1550, pulseNs: 100, seed: 31 }, { locationA: 'Hut', locationB: 'Cabinet' });
  const ba = simShot(reverseLink(link), { lambda: 1550, pulseNs: 1000, seed: 32 }, { locationA: 'Cabinet', locationB: 'Hut' });
  const r = bidirectional(ab.trace, ba.trace);
  const hid = near(r.events, 7940, 15)[0];
  assert.ok(hid, 'the splice near B is in the table');
  assert.deepEqual(hid.oneEnd, { from: 'ab', reason: 'dead-zone' });
  assert.equal(hid.lossDb, null);
  assert.ok(/inside its attenuation dead zone \(about \d+\.\d m for a 1000 ns pulse\)/.test(hid.note), hid.note);
  const bConn = r.events.find((e) => e.place === 'b-connector')!;
  assert.ok(bConn.lossBaDb! > 0.5, 'from B the connector reading includes the hidden splice');
  assert.ok(bConn.flags.includes('includes-hidden-event') && bConn.merged!.shot === 'ba');
  assert.ok(Math.abs(bConn.merged!.correctedLossDb! - 0.35) <= 0.04, `corrected ${bConn.merged!.correctedLossDb}`);
  assert.ok(r.steps.some((s) => s.step === 'Pulse widths differ'));
  assert.ok(Math.abs(near(r.events, 5000)[0].lossDb! - 0.2) <= 0.03);
  noEmDash(r);
});

test('labels are respected: a reading labeled a ghost is left out, then measured at the mapped position', () => {
  const { ab, ba } = gainerPair();
  const baSplice = ba.trace.events.find((e) => Math.abs(e.xM - 5505.5) < 20 && e.type !== 'end')!;
  const baLabeled = applyLabels(ba.trace, { [baSplice.id]: 'ghost' });
  const r0 = bidirectional(ab.trace, baLabeled);
  const sp0 = near(r0.events, 4000)[0];
  assert.equal(sp0.ba, null);
  assert.equal(sp0.lossDb, null);
  assert.deepEqual(sp0.oneEnd, { from: 'ab', reason: 'not-explained' });
  // with the B->A samples, the loss at the mapped position is measured there and averaged
  const r = bidirectional(ab.trace, baLabeled, { sor: { ba: ba.sor } });
  const sp = near(r.events, 4000)[0];
  assert.ok(sp.flags.includes('measured-at-mapped-position'));
  assert.equal(sp.ba!.measured, true);
  assert.ok(Math.abs(sp.lossBaDb! - 0.65) <= 0.05, `measured ${sp.lossBaDb}`);
  assert.ok(Math.abs(sp.lossDb! - 0.1) <= 0.04, `average ${sp.lossDb}`);
});

test('a labeled far end is the end of the fiber under test', () => {
  const { ab, ba } = gainerPair();
  const bConnAb = ab.trace.events.find((e) => Math.abs(e.xM - 8505.5) < 20)!;
  const labeled = applyLabels(ab.trace, { [bConnAb.id]: 'end' });
  const r = bidirectional(labeled, ba.trace);
  assert.equal(r.alignment.a.endHow, 'labeled');
  assert.equal(r.alignment.a.endEventId, bConnAb.id);
  assert.equal(r.length.agree, true);
});

// ── multimode (the engine simulates singlemode only): hand-built traces at 850 nm
function ev(id: string, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null = null): TraceEvent {
  return { id, source: 'sor', index: 1, xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: 3, flags: [] };
}
function mm(events: TraceEvent[], launchM: number, locA: string, locB: string): AnalyzedTrace {
  return {
    id: '00ff00ff00ff00ff', fileName: 'x.sor', sha256: '', warnings: [], sorEvents: events, engineEvents: [], events, endM: events.find((e) => e.type === 'end')!.xM, totalLossDb: null, noiseFloorDb: -50,
    launch: { detected: true, xM: launchM, note: '' },
    meta: { wavelengthNm: 850, pulseNs: 10, ior: 1.496, bscDb: -68, rangeM: 2000, spacingM: 0.1, n: 20000, averages: 1, averagingTimeS: 15, dateIso: '', cableId: 'MM1', fiberId: '3', locationA: locA, locationB: locB, operator: '', comment: '', supplier: '', mainframe: '', softwareRev: '' },
  };
}

test('multimode: the average is reference only (EXFO AN043)', () => {
  const ab = mm([ev('l', 100, 'launch', 0.3, -40), ev('c', 300, 'reflective', 0.5, -45), ev('e', 600, 'end', null, -14)], 100, 'MDF', 'IDF');
  const ba = mm([ev('l', 100, 'launch', 0.3, -40), ev('c', 400, 'reflective', 0.3, -45), ev('e', 600, 'end', null, -14)], 100, 'IDF', 'MDF');
  const r = bidirectional(ab, ba);
  assert.equal(r.valid, false);
  assert.equal(r.averaging, 'multimode-reference-only');
  assert.ok(r.warnings.some((w) => /Multimode wavelength \(850 nm\).*EXFO Application Note 043/.test(w)));
  const c = near(r.events, 300, 2)[0];
  assert.ok(Math.abs(c.lossDb! - 0.4) < 1e-9, 'still shown for reference');
});
