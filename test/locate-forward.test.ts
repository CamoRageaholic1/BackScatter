// (a) Forward / inverse consistency on every Backscatter route:
// random points along the route -> expected display distance from our forward model AND from
// BSRoute.displayAt -> locate() -> the same ground feet (within 1 ft) as BSRoute's own inversion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BSRoute, BS_SCENARIOS } from '../src/engine.js';
import { scenarioToRoute } from '../src/plant/providers/backscatter.js';
import { locate } from '../src/locate/locate.js';
import { displayForFiberA, expectedDisplayM, expectedEndM } from '../src/locate/forward.js';
import { buildCableModel } from '../src/plant/model.js';

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

for (const s of BS_SCENARIOS) {
  test(`forward/inverse: ${s.id}`, () => {
    const route = scenarioToRoute(s);
    const L = BSRoute.layout(s);
    const R = rng(0xbeef ^ s.id.length);
    const pts: number[] = [];
    for (let k = 0; k < 120; k++) pts.push(R() * L.totalFiberM);
    // every structure's known point on the short routes; an even sample of 60 on the long ones
    const withPoint = L.structures.filter((o: { pointFiberM: number }) => o.pointFiberM > 0);
    const stride = Math.max(1, Math.floor(withPoint.length / 60));
    for (let k = 0; k < withPoint.length; k += stride) pts.push(withPoint[k].pointFiberM);
    let n = 0;
    let worstDisp = 0;
    let worstGround = 0;
    let worstB = 0;
    const cases = [
      { lam: 1310, ior: 1.4676, launch: s.launchCableM },
      { lam: 1550, ior: 1.46, launch: s.launchCableM },           // unit left on the wrong IOR
      { lam: 1625, ior: 1.4686, launch: 0 },                       // no launch cable: 2 m jumper in BSRoute
    ].map((c) => ({ ...c, model: buildCableModel(route, { lambdaNm: c.lam }) }));
    for (const fiberM of pts) {
      const truth = BSRoute.locateFiber(s, fiberM);
      for (const c of cases) {
        const launchDisp = BSRoute.displayAt(s, 0, { lambda: c.lam, launchM: c.launch, ior: c.ior });
        // A end
        const bs = BSRoute.displayAt(s, fiberM, { lambda: c.lam, launchM: c.launch, ior: c.ior });
        const ours = displayForFiberA(c.model, fiberM, { iorUsed: c.ior, launchM: launchDisp });
        worstDisp = Math.max(worstDisp, Math.abs(bs - ours));
        const r = locate({ route, displayM: bs, iorUsed: c.ior, lambdaNm: c.lam, launchM: launchDisp });
        if (!truth.inside) {
          worstGround = Math.max(worstGround, Math.abs(r.groundFt - truth.groundFt));
          // at a bare pole a point is both the end of one span and the start of the next: compare spans only mid-span
          const sp = truth.spanTo ? L.structures.find((o: { id: string }) => o.id === truth.spanTo) : null;
          const mid = sp && truth.offsetFt > 1 && truth.offsetFt < sp.spanFt - 1;
          if (mid && truth.spanTo !== truth.spanFrom && r.where.kind === 'span') {
            assert.equal(r.where.spanFrom, truth.spanFrom, `${s.id} ${fiberM.toFixed(1)} m: span start`);
            assert.equal(r.where.spanTo, truth.spanTo, `${s.id} ${fiberM.toFixed(1)} m: span end`);
          }
        }
        // our own round trip is exact
        const rr = locate({ route, displayM: ours, iorUsed: c.ior, lambdaNm: c.lam, launchM: launchDisp });
        assert.ok(Math.abs(rr.groundFt - r.groundFt) <= 0.11, `${s.id}: round trip ${rr.groundFt} vs ${r.groundFt}`);
        // B end
        const bsB = BSRoute.displayAt(s, fiberM, { lambda: c.lam, launchM: c.launch, ior: c.ior, fromFarEnd: true });
        const oursB = displayForFiberA(c.model, fiberM, { iorUsed: c.ior, launchM: launchDisp, direction: 'B' });
        worstDisp = Math.max(worstDisp, Math.abs(bsB - oursB));
        const rB = locate({ route, displayM: bsB, iorUsed: c.ior, lambdaNm: c.lam, launchM: launchDisp, direction: 'B' });
        if (!truth.inside) worstB = Math.max(worstB, Math.abs(rB.groundFt - truth.groundFt));
        n++;
      }
    }
    // BSRoute rounds totalFiberM to 0.01 m (shows in B-end displays) and ground feet to 0.1 ft
    assert.ok(worstDisp < 0.01, `${s.id}: forward model vs BSRoute.displayAt worst ${worstDisp} m`);
    assert.ok(worstGround <= 1, `${s.id}: A-end ground error worst ${worstGround} ft`);
    assert.ok(worstB <= 1, `${s.id}: B-end ground error worst ${worstB} ft`);
    assert.ok(n > 300);
    // and the one-call form agrees with the prebuilt-model form
    const f0 = pts[0];
    assert.ok(Math.abs(expectedDisplayM(route, { fiberM: f0 }, { iorUsed: 1.4676, lambdaNm: 1310, launchM: 1000 }) - displayForFiberA(cases[0].model, f0, { iorUsed: 1.4676, launchM: 1000 })) < 1e-9);
  });
}

test('forward: expectedEndM is the far FDP for each direction', () => {
  const s = BS_SCENARIOS.find((x) => x.id === 'gainer');
  const route = scenarioToRoute(s);
  const L = BSRoute.layout(s);
  const launch = BSRoute.displayAt(s, 0, { lambda: 1550, launchM: 1000, ior: 1.4682 });
  const a = expectedEndM(route, { iorUsed: 1.4682, lambdaNm: 1550, launchM: launch });
  assert.ok(Math.abs((a as number) - BSRoute.displayAt(s, L.totalFiberM, { lambda: 1550, launchM: 1000, ior: 1.4682 })) < 0.01);
  const b = expectedEndM(route, { iorUsed: 1.4682, lambdaNm: 1550, launchM: launch, direction: 'B' });
  assert.ok(Math.abs((b as number) - BSRoute.displayAt(s, 0, { lambda: 1550, launchM: 1000, ior: 1.4682, fromFarEnd: true })) < 0.01);
});

test('forward: fiber-type section (Gainer G.657.A1 relocation reel) is integrated exactly', () => {
  const s = BS_SCENARIOS.find((x) => x.id === 'gainer');
  const route = scenarioToRoute(s);
  const m = buildCableModel(route, { lambdaNm: 1550 });
  assert.equal(m.sections.length, 4, 'IFC, G.652.D, G.657.A1 (SC-A to SC-B), G.652.D');
  assert.equal(m.sections[2].n, 1.4679);
  const L = BSRoute.layout(s);
  const past = L.structures.find((o: { id: string }) => o.id === 'P-60').pointFiberM;
  const bs = BSRoute.displayAt(s, past, { lambda: 1550, launchM: 1000, ior: 1.4682 });
  const r = locate({ route, displayM: bs, iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 });
  assert.ok(r.corrections.some((c) => c.step === 'fiber-type sections'), 'the worked math shows the section correction');
  assert.ok(Math.abs(r.fiberM - past) < 0.01, `${r.fiberM} vs ${past}`);
});
