// (c) Helix calibration: with the route's helix factor deliberately wrong, the known splice cases and
// patch points on the trace pull it back to the truth, and the location with it. With the right helix,
// calibration leaves it alone. Also manual references and honest refusals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BSRoute, BS_SCENARIOS } from '../src/engine.js';
import { scenarioToRoute } from '../src/plant/providers/backscatter.js';
import { locate } from '../src/locate/locate.js';
import { calibrateHelix } from '../src/locate/calibrate.js';
import { pickFaultLikeATech, shootScenario } from '../src/locate/bench.js';
import type { LocateResult } from '../src/contract.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const get = (id: string) => BS_SCENARIOS.find((s) => s.id === id);
const pickOf = (r: LocateResult) => (r.where.kind === 'span' ? { span: [r.where.spanFrom, r.where.spanTo as string] } : { structure: r.where.structure ?? r.where.spanFrom });

function shot(scn: any, dir: 'A' | 'B' = 'A') {
  const lam = scn.ideal.lambdas.includes(1550) ? 1550 : scn.ideal.lambdas[0];
  return shootScenario(scn, scn.ideal.strand, { lambdaNm: lam, pulseNs: scn.ideal.refinePulseNs ?? scn.ideal.pulseNs, rangeM: scn.ideal.rangeM, avgSec: scn.ideal.avgSec, direction: dir });
}

const CASES: Array<{ id: string; dir: 'A' | 'B'; wrong: number; mustMissUncalibrated: boolean }> = [
  { id: 'glaze', dir: 'A', wrong: 0.5, mustMissUncalibrated: true },
  { id: 'opening-day', dir: 'A', wrong: 0.5, mustMissUncalibrated: true },
  { id: 'downeast-long-haul', dir: 'A', wrong: 0.5, mustMissUncalibrated: true },
  { id: 'gainer', dir: 'B', wrong: 0.5, mustMissUncalibrated: false },
  { id: 'ghost-of-moosehead', dir: 'A', wrong: 2.5, mustMissUncalibrated: true },
];

const table: string[] = [];

for (const c of CASES) {
  test(`calibration recovers the helix on ${c.id} (route says ${c.wrong}%)`, () => {
    const scn = get(c.id);
    const truthPct = scn.cable.efl * 100;
    const t = BSRoute.faultTruth(scn)[0];
    const s = shot(scn, c.dir);
    assert.ok(!s.live);
    const route = scenarioToRoute(scn);
    route.cable.helixFactorPct = c.wrong;
    const pick = pickFaultLikeATech(scenarioToRoute(scn), s);
    assert.ok(pick);
    const base = { route, displayM: pick.event.xM, iorUsed: s.ior, lambdaNm: s.lambdaNm, launchM: s.launchDisplayM, direction: c.dir, resolutionM: s.resolutionM, spacingM: s.spacingM, traceEvents: s.events };
    const off = locate({ ...base, calibrate: 'off' });
    const on = locate({ ...base, calibrate: 'auto' });
    assert.ok(on.calibration?.used, on.calibration?.note ?? "no calibration");
    assert.ok(Math.abs(on.calibration.helixFactorPct - truthPct) < 0.05, `fitted ${on.calibration.helixFactorPct}% vs truth ${truthPct}%`);
    assert.ok(on.calibration.matched.length >= 1);
    const resTol = Math.max(3, s.spacingM, s.resolutionM / 10);   // an event marker is good to about a sample / a tenth of the pulse
    for (const mm of on.calibration.matched) assert.ok(Math.abs(mm.residualM) < resTol, `residual ${mm.residualM} m at ${mm.structureId} (tolerance ${resTol.toFixed(1)} m)`);
    assert.ok(on.corrections.some((st) => /calibrated on the trace/.test(st.note)), 'the worked math says the helix was calibrated');
    const jOn = BSRoute.judge(scn, pickOf(on));
    const jOff = BSRoute.judge(scn, pickOf(off));
    assert.ok(jOn.hit, `calibrated: ${on.summary}`);
    if (c.mustMissUncalibrated) assert.ok(!jOff.hit, `uncalibrated with ${c.wrong}% should miss: ${off.summary}`);
    const errOff = Math.abs(off.groundFt - t.groundFt);
    const errOn = Math.abs(on.groundFt - t.groundFt);
    assert.ok(errOn < errOff, `error ${errOn.toFixed(0)} ft calibrated vs ${errOff.toFixed(0)} ft`);
    table.push(`${c.id.padEnd(19)} route ${c.wrong.toFixed(1)}% -> fitted ${on.calibration.helixFactorPct.toFixed(2)}% (truth ${truthPct.toFixed(1)}%), ${String(on.calibration.matched.length).padStart(2)} known points, error ${errOff.toFixed(0).padStart(4)} ft -> ${errOn.toFixed(0).padStart(3)} ft, band +/-${Math.max(off.uncertaintyFt.plus, off.uncertaintyFt.minus).toFixed(0)} -> +/-${Math.max(on.uncertaintyFt.plus, on.uncertaintyFt.minus).toFixed(0)} ft`);
  });
}

test('calibration leaves a right helix alone', () => {
  for (const id of ['glaze', 'opening-day', 'ghost-of-moosehead', 'downeast-long-haul']) {
    const scn = get(id);
    const s = shot(scn);
    const route = scenarioToRoute(scn);
    const cal = calibrateHelix(route, s.events, { iorUsed: s.ior, lambdaNm: s.lambdaNm, launchM: s.launchDisplayM, resolutionM: s.resolutionM, spacingM: s.spacingM });
    assert.ok(!cal.used || Math.abs(cal.helixFactorPct - route.cable.helixFactorPct) < 0.02, `${id}: ${cal.note}`);
    assert.match(cal.note, /already fits|Not used/);
  }
});

test('calibration says so when there is nothing to calibrate against', () => {
  const scn = get('plowed-under');
  const s = shot(scn);
  const route = scenarioToRoute(scn);
  const cal = calibrateHelix(route, s.events, { iorUsed: s.ior, lambdaNm: s.lambdaNm, launchM: s.launchDisplayM, resolutionM: s.resolutionM, spacingM: s.spacingM });
  assert.equal(cal.used, false);
  assert.match(cal.note, /no usable events|lines up/);
  const noEvents = calibrateHelix(route, [], { iorUsed: s.ior, lambdaNm: s.lambdaNm });
  assert.equal(noEvents.used, false);
});

test('manual references: "this event is SC-196 at P-196" fits the helix', () => {
  const scn = get('glaze');
  const s = shot(scn);
  const route = scenarioToRoute(scn);
  route.cable.helixFactorPct = 0.5;
  const L = BSRoute.layout(scn);
  const p196 = L.structures.find((o: any) => o.id === 'P-196');
  const x = BSRoute.displayAt(scn, p196.pointFiberM, { lambda: s.lambdaNm, launchM: s.launchPhysM, ior: s.ior });
  const r = locate({ route, displayM: BSRoute.displayAt(scn, BSRoute.faultTruth(scn)[0].fiberM, { lambda: s.lambdaNm, launchM: s.launchPhysM, ior: s.ior }), iorUsed: s.ior, lambdaNm: s.lambdaNm, launchM: s.launchComputedM, calibrate: [{ displayM: x, structureId: 'P-196' }] });
  assert.ok(r.calibration?.used, r.calibration?.note ?? "no calibration");
  assert.ok(Math.abs(r.calibration.helixFactorPct - 1.5) < 0.01, String(r.calibration.helixFactorPct));
  assert.ok(BSRoute.judge(scn, pickOf(r)).hit);
  const bad = calibrateHelix(route, [], { iorUsed: s.ior, lambdaNm: s.lambdaNm, launchM: s.launchComputedM, refs: [{ displayM: 1000, structureId: 'AUG-HUT' }] });
  assert.equal(bad.used, false, 'the entrance splice does not depend on the helix');
});

test('an explicit helix override skips auto calibration', () => {
  const scn = get('glaze');
  const s = shot(scn);
  const r = locate({ route: scenarioToRoute(scn), displayM: 9000, iorUsed: s.ior, lambdaNm: s.lambdaNm, launchM: s.launchDisplayM, traceEvents: s.events, calibrate: 'auto', helixFactorPct: 1.0 });
  assert.equal(r.calibration?.used, false);
  assert.equal(r.used?.helixFactorPct, 1.0);
});

test('calibration table', () => {
  console.log('\n' + table.join('\n') + '\n');
  assert.equal(table.length, CASES.length);
});
