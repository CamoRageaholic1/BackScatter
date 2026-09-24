// Multi-cable routes (a feeder handing the strand to a distribution cable at a splice closure) and
// splice coil footage semantics. The first test is checked against a hand calculation written out below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locate } from '../src/locate/locate.js';
import { calibrateHelixDetailed } from '../src/locate/calibrate.js';
import { expectedDisplayM } from '../src/locate/forward.js';
import { buildCableModel } from '../src/plant/model.js';
import { checkRoute, validateRoute } from '../src/plant/schema.js';
import type { PlantRoute, RouteStructure, TraceEvent } from '../src/contract.js';

const FT = 0.3048;
const D1 = 'D1 48ct distribution';

/** Fictional hand-check route: 144ct feeder (helix 1.6%, G.652.D) to 48ct distribution (helix 1.1%, G.657.A1) at SC-FD on P-5. */
function handRoute(coil: Partial<NonNullable<RouteStructure['splice']>> = { coilFtTotal: 100 }): PlantRoute {
  return validateRoute({
    id: 'file:hand-check', name: 'Hand check (fictional)', provider: 'file',
    cable: { name: 'F1 144ct feeder', fiberType: 'G652D', count: 144, helixFactorPct: 1.6, sagPct: 0.2, groupIndex: { 1550: 1.4682 }, spec: 'SZ-stranded loose tube', reel: { id: 'F1-R1', markStart: 1000, markDir: 1 } },
    insidePlant: { ifcFt: 100, entranceCoilFt: 50 },
    structures: [
      { id: 'HUT', kind: 'hut', spanFt: 0 },
      { id: 'P-1', kind: 'pole', spanFt: 150, spanType: 'ug', riserFt: 30 },
      { id: 'P-2', kind: 'pole', spanFt: 200, spanType: 'aerial' },
      { id: 'P-3', kind: 'pole', spanFt: 200, spanType: 'aerial' },
      { id: 'P-4', kind: 'pole', spanFt: 200, spanType: 'aerial' },
      {
        id: 'P-5', kind: 'pole', spanFt: 200, spanType: 'aerial',
        splice: { id: 'SC-FD', ...coil, reelAfter: 'D1-R1', markStart: 5000, markDir: 1, cableAfter: { name: D1, fiberType: 'G657A1', count: 48, helixFactorPct: 1.1, sagPct: 0.3, groupIndex: { 1550: 1.4679 }, spec: 'SZ-stranded loose tube' } },
      },
      { id: 'P-6', kind: 'pole', spanFt: 180, spanType: 'aerial' },
      { id: 'P-7', kind: 'pole', spanFt: 180, spanType: 'aerial', slackFt: 60 },
      { id: 'P-8', kind: 'pole', spanFt: 180, spanType: 'aerial' },
      { id: 'FDH', kind: 'cabinet', spanFt: 40, spanType: 'ug', slackFt: 40 },
    ],
    aEnd: { id: 'HUT', name: 'Hand hut' }, bEnd: { id: 'FDH', name: 'FDH (hand)' },
  });
}

// ---- the hand calculation: a break 70 ft (ground) past P-7, shot at 1550 nm, unit on IOR 1.4682, 1,000 m launch
// feeder sheath from the entrance splice: entrance coil 50; UG 150 -> 200; riser 30 -> 230;
// four aerial spans 200 x 1.002 = 200.4 each -> 1,031.6 at P-5; splice coil A side 100/2 = 50 -> splice point 1,081.6
const feederSheath = 50 + 150 + 30 + 4 * 200 * 1.002 + 50;                         // 1,081.6 ft
const feederFiberFt = 100 + feederSheath * 1.016;                                   // IFC 100 + 1,098.9056 = 1,198.9056 ft
// distribution sheath from the splice point: coil B side 50; 180 x 1.003 = 180.54 twice -> 411.08 at P-7;
// slack 60 -> 471.08; 70 ft of ground x 1.003 = 70.21 -> 541.29
const distSheath = 50 + 2 * 180 * 1.003 + 60 + 70 * 1.003;                          // 541.29 ft
const distFiberFt = distSheath * 1.011;                                             // 547.24419 ft
const opl = 1.4682 * feederFiberFt * FT + 1.4679 * distFiberFt * FT;                // group path, meters
const displayA = 1000 + opl / 1.4682;
// from the B end: the rest of P-7 to P-8 (110 x 1.003) + 180 x 1.003 wait: P-8 to FDH is UG 40, FDH slack 40
const distTotalSheath = 50 + 2 * 180 * 1.003 + 60 + 180 * 1.003 + 40 + 40;         // 731.62 ft to the far end of the FDH slack
const fromBFiberFt = (distTotalSheath - distSheath) * 1.011;                        // 190.33 x 1.011
const displayB = 1000 + (1.4679 * fromBFiberFt * FT) / 1.4682;

test('multi-cable: a break in the distribution cable matches the hand calculation', () => {
  assert.ok(Math.abs(feederSheath - 1081.6) < 1e-9 && Math.abs(distSheath - 541.29) < 1e-9, 'hand numbers');
  const route = handRoute();
  const r = locate({ route, displayM: displayA, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000, resolutionM: 3, spacingM: 0.25 });
  assert.equal(r.where.kind, 'span');
  assert.equal(r.where.spanFrom, 'P-7');
  assert.equal(r.where.spanTo, 'P-8');
  assert.equal(r.where.cable, D1);
  assert.ok(Math.abs(r.where.offsetFt - 70) < 0.05, `offset ${r.where.offsetFt}`);
  assert.ok(Math.abs(r.groundFt - (150 + 4 * 200 + 2 * 180 + 70)) < 0.05, `ground ${r.groundFt}`);        // 1,380 ft
  assert.ok(Math.abs(r.cableFt - (feederSheath + distSheath)) < 0.05, `sheath ${r.cableFt}`);           // 1,622.89 ft
  assert.ok(Math.abs(r.fiberM - (feederFiberFt + distFiberFt) * FT) < 0.005, `fiber ${r.fiberM}`);      // 532.23 m
  assert.equal(r.nearestMark?.reel, 'D1-R1');
  assert.equal(r.nearestMark?.expectedMarkAtFault, Math.round(5000 + distSheath));                     // 5541: marks restart on the new reel
  // the worked math shows both cables, the G.657.A1 index and the coil convention
  const per = r.corrections.find((c) => c.step === 'divide by (1 + helix), per cable')!;
  assert.ok(per && Math.abs(per.value - (feederSheath + distSheath)) < 0.05);
  assert.match(per.note, /F1 144ct feeder: 1,081\.6 ft of sheath = 1,098\.9 ft of fiber \(helix 1\.60%/);
  assert.match(per.note, /D1 48ct distribution, helix 1\.10%/);
  assert.ok(r.corrections.some((c) => c.step === 'fiber-type sections'), 'G.657.A1 group index integrated');
  assert.ok(r.corrections.some((c) => /SC-FD: coilFtTotal 100 ft at the closure, split evenly: 50 ft each side/.test(c.note)), r.corrections.map((c) => c.note).join(' | '));
  const helix = r.uncertaintyFt.sources.filter((x) => /helix factor of/.test(x.name));
  assert.equal(helix.length, 2, 'one helix tolerance per cable');
  assert.match(r.summary, /\(D1 48ct distribution\)/);
  assert.equal(r.used?.helixFactorPct, 1.1);
  // from the B end, the same place
  const rB = locate({ route, displayM: displayB, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000, direction: 'B' });
  assert.equal(rB.where.spanFrom, 'P-7');
  assert.ok(Math.abs(rB.groundFt - 1380) < 0.05, `B ground ${rB.groundFt}`);
  // the forward model agrees with the hand calculation both ways
  assert.ok(Math.abs(expectedDisplayM(route, { groundFt: 1380 }, { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 }) - displayA) < 1e-6);
  assert.ok(Math.abs(expectedDisplayM(route, { groundFt: 1380 }, { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000, direction: 'B' }) - displayB) < 1e-6);
});

test('multi-cable: treating the distribution as more feeder puts the break in the wrong place', () => {
  const route = handRoute();
  const flat = structuredClone(route);
  delete flat.structures[5].splice!.cableAfter;
  const good = locate({ route, displayM: displayA, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 });
  const bad = locate({ route: flat, displayM: displayA, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 });
  assert.ok(Math.abs(bad.groundFt - good.groundFt) > 2, `${bad.groundFt} vs ${good.groundFt}`);
});

test('splice coils: coilFtTotal 100 = coilFtEachSide 50 = deprecated coilFt 50; both is an error', () => {
  const at = (coil: Partial<NonNullable<RouteStructure['splice']>>) => locate({ route: handRoute(coil), displayM: displayA, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 });
  const total = at({ coilFtTotal: 100 });
  const each = at({ coilFtEachSide: 50 });
  const old = at({ coilFt: 50 });
  assert.equal(each.groundFt, total.groundFt);
  assert.equal(old.groundFt, total.groundFt);
  assert.ok(each.corrections.some((c) => /coilFtEachSide 50 ft, 100 ft stored/.test(c.note)));
  assert.ok(old.corrections.some((c) => /coilFt 50 ft read as each side \(deprecated field\)/.test(c.note)));
  // reading a 100 ft total as 100 ft EACH side stores 100 ft more sheath before the break: 70 ft into the
  // span is only 70.2 ft of sheath, so the point moves back into P-7's 60 ft slack loop
  const doubled = at({ coilFtEachSide: 100 });
  assert.equal(doubled.where.kind, 'structure');
  assert.equal(doubled.where.structure, 'P-7');
  assert.equal(doubled.where.part, 'slack');
  const oldCheck = checkRoute({ ...handRoute(), structures: handRoute({ coilFt: 50 }).structures });
  assert.ok(oldCheck.warnings.some((w) => /coilFt, which is deprecated and read as the coil on EACH side/.test(w)));
  const twoWays = structuredClone(handRoute()) as any;
  twoWays.structures[5].splice.coilFtEachSide = 50;          // coilFtTotal 100 is already there
  const both = checkRoute(twoWays);
  assert.equal(both.ok, false);
  assert.match(both.errors.join('\n'), /gives coilFtEachSide and coilFtTotal; give one/);
});

test('multi-cable validation', () => {
  const r = handRoute() as any;
  r.structures[0].splice = { id: 'ES', cableAfter: { name: 'X', fiberType: 'G652D', helixFactorPct: 1 } };
  assert.match(checkRoute(r).errors.join('\n'), /cableAfter on the entrance splice/);
  const r2 = handRoute() as any;
  r2.structures[5].splice.fiberTypeAfter = 'G657A1';
  assert.match(checkRoute(r2).errors.join('\n'), /gives cableAfter and fiberTypeAfter/);
  const r3 = handRoute() as any;
  delete r3.structures[5].splice.reelAfter;
  delete r3.structures[5].splice.markStart;
  delete r3.structures[5].splice.markDir;
  assert.ok(checkRoute(r3).warnings.some((w: string) => /without a reelAfter/.test(w)));
  const m = buildCableModel(handRoute(), { lambdaNm: 1550 });
  assert.equal(m.cables.length, 2);
  assert.ok(Math.abs(m.cables[0].toCableFt - feederSheath) < 1e-9);
  assert.equal(m.reels.map((x) => x.reel).join(','), 'F1-R1,D1-R1');
});

test('multi-cable: helix overrides per cable', () => {
  const route = handRoute();
  const wrong = structuredClone(route);
  wrong.structures[5].splice!.cableAfter!.helixFactorPct = 0.5;
  const fixed = locate({ route: wrong, displayM: displayA, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000, helixBySection: { [D1]: 1.1 } });
  assert.ok(Math.abs(fixed.groundFt - 1380) < 0.05);
  const first = locate({ route, displayM: displayA, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000, helixFactorPct: 1.6 });
  assert.ok(first.warnings.some((w) => /overrides the first cable \(F1 144ct feeder\) only/.test(w)));
  const typo = locate({ route, displayM: displayA, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000, helixBySection: { 'D9 nope': 1 } });
  assert.ok(typo.warnings.some((w) => /not on this route/.test(w)));
});

// ---- calibration per cable on a longer fictional route: 60-pole feeder with reel splices at P-20 and
// P-40, the cable change at P-60, a 40-pole distribution with a reel splice at P-80, a break past P-90.
function longRoute(feederHelix: number, distHelix: number): PlantRoute {
  const S: RouteStructure[] = [{ id: 'HUT', kind: 'hut', spanFt: 0 }];
  for (let i = 1; i <= 100; i++) {
    const s: RouteStructure = { id: `P-${i}`, kind: 'pole', spanFt: 190 + (i * 37) % 40, spanType: i === 1 ? 'ug' : 'aerial' };
    if (i === 1) s.riserFt = 30;
    if (i % 15 === 0) s.slackFt = 100;
    if (i === 20 || i === 40) s.splice = { id: `SC-${i}`, coilFtEachSide: 60, reelAfter: `F1-R${i / 20 + 1}`, markStart: 10000 * (i / 20), markDir: 1 };
    if (i === 60) s.splice = { id: 'SC-X', coilFtTotal: 80, reelAfter: 'D1-R1', markStart: 3000, markDir: 1, cableAfter: { name: D1, fiberType: 'G657A1', helixFactorPct: distHelix, sagPct: 0.3, groupIndex: { 1310: 1.4674, 1550: 1.4679 } } };
    if (i === 80) s.splice = { id: 'SC-80', coilFtEachSide: 50, reelAfter: 'D1-R2', markStart: 7000, markDir: -1 };
    S.push(s);
  }
  S.push({ id: 'FDH', kind: 'cabinet', spanFt: 60, spanType: 'ug', slackFt: 40 });
  return validateRoute({
    id: 'file:long-check', name: 'Long check (fictional)', provider: 'file',
    cable: { name: 'F1 144ct feeder', fiberType: 'G652D', helixFactorPct: feederHelix, sagPct: 0.2, groupIndex: { 1310: 1.4676, 1550: 1.4682 }, reel: { id: 'F1-R1', markStart: 100, markDir: 1 } },
    insidePlant: { ifcFt: 120, entranceCoilFt: 50 }, structures: S, aEnd: { id: 'HUT', name: 'Long hut' }, bEnd: { id: 'FDH', name: 'FDH long' },
  });
}

function syntheticEvents(truth: PlantRoute, dir: 'A' | 'B'): { events: TraceEvent[]; fault: number } {
  const ctx = { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000, direction: dir };
  const ev = (id: string, x: number, type: TraceEvent['type'], loss: number): TraceEvent => ({ id, source: 'engine', index: 0, xM: x, type, lossDb: loss, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: [] });
  const events = ['P-20', 'P-40', 'P-60', 'P-80'].map((p, k) => ev(`e${k}`, expectedDisplayM(truth, { structureId: p }, ctx) + 0.2 * (k % 2 ? 1 : -1), k % 2 ? 'gain' : 'nonreflective', k % 2 ? -0.08 : 0.09));
  const g = buildCableModel(truth, { lambdaNm: 1550 }).byId.get('P-90')!.groundFt + 55;
  const fault = expectedDisplayM(truth, { groundFt: g }, ctx);
  events.push(ev('break', fault, 'end', 0));
  return { events: events.sort((a, b) => a.xM - b.xM), fault };
}

for (const dir of ['A', 'B'] as const) {
  test(`multi-cable calibration fits each cable's helix (shot from ${dir})`, () => {
    const truth = longRoute(1.6, 1.1);
    const asBuilt = longRoute(1.0, 0.5);
    const { events, fault } = syntheticEvents(truth, dir);
    const base = { route: asBuilt, displayM: fault, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000, direction: dir, resolutionM: 3, spacingM: 0.25, traceEvents: events };
    const off = locate({ ...base, calibrate: 'off' });
    const on = locate({ ...base, calibrate: 'auto' });
    const want = locate({ ...base, route: truth, calibrate: 'off' });
    const secs = on.calibration?.sections ?? [];
    assert.equal(secs.length, 2, on.calibration?.note ?? "no calibration");
    const f1 = secs.find((x) => x.cable === 'F1 144ct feeder')!;
    const d1 = secs.find((x) => x.cable === D1)!;
    // the synthetic events carry +/-0.2 m of marker jitter: about 0.02% of helix over a few thousand feet
    assert.ok(f1.used && Math.abs(f1.helixFactorPct - 1.6) < 0.03, JSON.stringify(f1));
    assert.ok(d1.used && Math.abs(d1.helixFactorPct - 1.1) < 0.03, JSON.stringify(d1));
    assert.equal(on.calibration?.helixFactorPct, d1.helixFactorPct, "the headline helix is the located point's cable");
    assert.ok(Math.abs(on.groundFt - want.groundFt) < 1.5, `calibrated ${on.groundFt} vs truth ${want.groundFt}`);
    // from A the break is about 20,000 ft out (0.6% of helix error: over 100 ft); from B about 2,300 ft (over 10 ft)
    assert.ok(Math.abs(off.groundFt - want.groundFt) > (dir === 'A' ? 100 : 10), `uncalibrated ${off.groundFt} vs truth ${want.groundFt}`);
    assert.ok(on.uncertaintyFt.sources.some((x) => /helix factor of D1 48ct distribution .*after calibration/.test(x.name)));
  });
}

test('multi-cable calibration: manual references, one per cable', () => {
  const truth = longRoute(1.6, 1.1);
  const ctx = { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 };
  const refs = ['P-40', 'P-80'].map((p) => ({ structureId: p, displayM: expectedDisplayM(truth, { structureId: p }, ctx) }));
  const cal = calibrateHelixDetailed(longRoute(1.0, 0.5), [], { ...ctx, refs });
  assert.ok(Math.abs(cal.helixPcts[0] - 1.6) < 0.005 && Math.abs(cal.helixPcts[1] - 1.1) < 0.005, JSON.stringify(cal.helixPcts));
  assert.ok(cal.calibration.used);
});
