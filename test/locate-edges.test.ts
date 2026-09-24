// locate() edge cases: inside plant, past the end, before the FDP, B-end reporting, the worked math,
// lat/lon interpolation, the expected jacket mark across a reel change, and useMarks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BSRoute, BS_SCENARIOS } from '../src/engine.js';
import { scenarioToRoute } from '../src/plant/providers/backscatter.js';
import { locate } from '../src/locate/locate.js';
import { expectedDisplayM } from '../src/locate/forward.js';
import { buildCableModel } from '../src/plant/model.js';
import { checkRoute, validateRoute } from '../src/plant/schema.js';
import { defaultRoutesDir } from '../src/plant/providers/file.js';
import type { PlantRoute } from '../src/contract.js';

const EM_DASH = String.fromCharCode(0x2014);
const first = scenarioToRoute(BS_SCENARIOS.find((s) => s.id === 'first-light'));
const example = (): PlantRoute => validateRoute(JSON.parse(readFileSync(join(defaultRoutesDir(), 'fictional-harrow-ridge-to-kettle-brook.route.json'), 'utf8')));
const shot = { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 };

test('inside plant: FDP, IFC, entrance coil, before the FDP', () => {
  const fdp = locate({ route: first, displayM: 1000.3, ...shot, resolutionM: 3, spacingM: 0.4 });
  assert.equal(fdp.where.kind, 'inside-plant');
  assert.equal(fdp.where.part, 'fdp');
  assert.ok(fdp.warnings.some((w) => /FDP/.test(w)));
  const ifc = locate({ route: first, displayM: 1015, ...shot });
  assert.equal(ifc.where.part, 'ifc', JSON.stringify(ifc.where));
  assert.equal(ifc.groundFt, 0);
  const m = buildCableModel(first, { lambdaNm: 1550 });
  const coil = locate({ route: first, displayM: expectedDisplayM(first, { cableFt: 20 }, shot), ...shot });
  assert.equal(coil.where.kind, 'inside-plant');
  assert.equal(coil.where.part, 'entrance-coil');
  assert.equal(m.entranceCoilFt, 40);
  const before = locate({ route: first, displayM: 950, ...shot });
  assert.equal(before.where.part, 'launch');
  assert.match(before.summary, /before the FDP/);
});

test('past the end is reported honestly', () => {
  const m = buildCableModel(first, { lambdaNm: 1550 });
  const r = locate({ route: first, displayM: 1000 + m.totalFiberM + 150, ...shot });
  assert.equal(r.where.kind, 'past-end');
  assert.equal(r.where.spanFrom, first.bEnd.id);
  assert.ok(r.where.offsetFt > 450 && r.where.offsetFt < 500, String(r.where.offsetFt));
  assert.ok(r.warnings.some((w) => /not on this route as built/.test(w)));
  assert.match(r.summary, /past the end/);
  const end = locate({ route: first, displayM: 1000 + m.totalFiberM, ...shot });
  assert.equal(end.where.knownElement?.kind, 'far-end');
});

test('B end: A-referenced ground, walk from the B end, same place as from A', () => {
  const s = BS_SCENARIOS.find((x) => x.id === 'plowed-under');
  const route = scenarioToRoute(s);
  const t = BSRoute.faultTruth(s)[0];
  const dB = BSRoute.displayAt(s, t.fiberM, { lambda: 1550, launchM: 1000, ior: 1.4682, fromFarEnd: true });
  const rB = locate({ route, displayM: dB, ...shot, direction: 'B' });
  const dA = BSRoute.displayAt(s, t.fiberM, { lambda: 1550, launchM: 1000, ior: 1.4682 });
  const rA = locate({ route, displayM: dA, ...shot });
  assert.ok(Math.abs(rA.groundFt - rB.groundFt) < 0.2, `${rA.groundFt} vs ${rB.groundFt}`);
  assert.equal(rB.where.spanFrom, rA.where.spanFrom);
  assert.ok(rB.corrections.some((c) => c.step === 'A-referenced sheath'));
  assert.ok(rB.corrections.some((c) => /^walk back from/.test(c.step)));
  assert.ok(rB.uncertaintyFt.sources.some((x) => /helix/.test(x.name)));
  // the helix band is measured from the shooting end: shorter from B here (the break is near the B end? compare)
  const m = buildCableModel(route, { lambdaNm: 1550 });
  const fromA = rA.cableFt;
  const fromB = m.endCableFt - rB.cableFt;
  const hA = rA.uncertaintyFt.sources.find((x) => /helix/.test(x.name))!.ft;
  const hB = rB.uncertaintyFt.sources.find((x) => /helix/.test(x.name))!.ft;
  assert.equal(fromA > fromB, hA > hB, 'helix uncertainty grows with sheath from the shooting end');
});

test('worked math is complete, in field language, and has no em dashes', () => {
  const r = locate({ route: first, displayM: 2345.6, iorUsed: 1.46, lambdaNm: 1550, launchM: 1000, resolutionM: 3.1, spacingM: 0.38 });
  const steps = r.corrections.map((c) => c.step);
  for (const want of ['OTDR display distance', 'minus launch cable', 'IOR correction', 'fiber from the A-end FDP', 'minus inside plant (IFC)', 'divide by (1 + helix)', 'minus entrance coil', 'sheath to ground in the span', 'ground feet from the A end']) {
    assert.ok(steps.includes(want), `missing step ${want}: ${steps.join(' / ')}`);
  }
  assert.ok(steps.some((s) => s.startsWith('walk the as-built')));
  const ior = r.corrections.find((c) => c.step === 'IOR correction')!;
  assert.ok(Math.abs(ior.value - (2345.6 - 1000) * (1.46 / 1.4682)) < 0.01);
  assert.ok(r.warnings.some((w) => /differs from the cable group index/.test(w)));
  const all = JSON.stringify(r);
  assert.ok(!all.includes(EM_DASH), 'no em dashes');
  assert.ok(r.summary.length < 400);
  assert.deepEqual(Object.keys(r.used ?? {}).sort(), ['direction', 'groupIndex', 'helixFactorPct', 'iorUsed', 'lambdaNm', 'launchM', 'sagPct']);
});

test('lat/lon interpolates between the span ends; search window brackets the band', () => {
  const route = example();
  const m = buildCableModel(route, { lambdaNm: 1550 });
  const o = m.structures[12];
  const n = m.structures[13];
  const g = o.groundFt + 0.25 * n.spanFt;
  const d = expectedDisplayM(route, { groundFt: g }, shot);
  const r = locate({ route, displayM: d, ...shot, resolutionM: 5, spacingM: 0.5 });
  assert.equal(r.where.kind, 'span');
  assert.equal(r.where.spanFrom, o.id);
  assert.ok(Math.abs(r.where.offsetFt - 0.25 * n.spanFt) < 0.2);
  const lat = (o.s.lat as number) + 0.25 * ((n.s.lat as number) - (o.s.lat as number));
  assert.ok(Math.abs((r.position.lat as number) - lat) < 1e-6);
  const w = r.searchWindow;
  assert.ok(w.fromGroundFt <= r.groundFt - r.uncertaintyFt.minus + 1e-6 && w.toGroundFt >= r.groundFt + r.uncertaintyFt.plus - 1e-6);
});

test('expected jacket mark follows the reel change (R-2 descending after the splice case)', () => {
  const route = example();
  const m = buildCableModel(route, { lambdaNm: 1550 });
  const sp = m.structures.find((o) => o.s.splice)!;
  const after = m.structures[sp.i + 3];
  const cab = after.cableInFt - 40;                      // 40 ft of sheath before the pole, on R-2
  const r = locate({ route, displayM: expectedDisplayM(route, { cableFt: cab }, shot), ...shot });
  const nm = r.nearestMark!;
  assert.equal(nm.reel, 'R-2');
  assert.equal(nm.markDir, -1);
  const startR2 = sp.s.splice!.markStart as number;
  assert.equal(nm.expectedMarkAtFault, Math.round(startR2 - (cab - (sp.spliceCableFt as number))));
  const beforeCase = locate({ route, displayM: expectedDisplayM(route, { cableFt: (sp.spliceCableFt as number) - 200 }, shot), ...shot });
  assert.equal(beforeCase.nearestMark?.reel, 'R-1');
  assert.equal(beforeCase.nearestMark?.expectedMarkAtFault, Math.round(4127 + (sp.spliceCableFt as number) - 200));
});

test('useMarks: jacket marks correct a span recorded short on the as-built', () => {
  const truth = example();
  const asBuilt = example();
  // P-12 to P-13 recorded 60 ft short (a wheel error); P-10 and P-15 have recorded marks around it
  const k = asBuilt.structures.findIndex((s) => s.id === 'P-13');
  asBuilt.structures[k].spanFt -= 60;
  const c = checkRoute(asBuilt);
  assert.ok(c.warnings.some((w) => /marks .* say/.test(w)), 'validation flags the disagreement');
  const m = buildCableModel(truth, { lambdaNm: 1550 });
  const target = m.structures.find((o) => o.id === 'P-30')!;
  const d = expectedDisplayM(truth, { groundFt: target.groundFt + 80 }, shot);
  const plain = locate({ route: asBuilt, displayM: d, ...shot });
  const marks = locate({ route: asBuilt, displayM: d, ...shot, useMarks: true });
  // the crew walks from P-30: the true point is 80 ft out
  assert.equal(marks.where.spanFrom, 'P-30');
  assert.ok(Math.abs(marks.where.offsetFt - 80) < 2, `with marks: ${marks.where.offsetFt} ft past P-30`);
  assert.equal(plain.where.spanFrom, 'P-30');
  assert.ok(Math.abs(plain.where.offsetFt - 140) < 2, `without marks the short span sends the crew 60 ft too far: ${plain.where.offsetFt} ft`);
  assert.ok(marks.uncertaintyFt.sources.some((x) => /jacket mark tolerance/.test(x.name)));
});

test('input checks', () => {
  assert.throws(() => locate({ route: first, displayM: NaN, ...shot }), /displayM/);
  assert.throws(() => locate({ route: first, displayM: 100, iorUsed: 2.1, lambdaNm: 1550 }), /IOR/);
  assert.throws(() => locate({ route: first, displayM: 100, iorUsed: 1.468, lambdaNm: 200 }), /lambdaNm/);
  const noSpec = structuredClone(first);
  delete noSpec.cable.groupIndex;
  const r = locate({ route: noSpec, displayM: 3000, ...shot });
  assert.ok(r.warnings.some((w) => /No group index in the spec/.test(w)));
  const ext = locate({ route: example(), displayM: 3000, iorUsed: 1.4686, lambdaNm: 1650, launchM: 1000 });
  assert.ok(ext.warnings.some((w) => /extrapolated/.test(w)), ext.warnings.join(' | '));
});
