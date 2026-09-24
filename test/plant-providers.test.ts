// Plant: schema and validation, the Backscatter provider's fidelity to BSRoute.layout, the file
// provider (ROUTES_DIR, rejected files), and the registry (PLANT_PROVIDERS, ranking, id routing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BSEngine, BSRoute, BS_SCENARIOS } from '../src/engine.js';
import { BackscatterProvider, scenarioToRoute } from '../src/plant/providers/backscatter.js';
import { defaultRoutesDir, FileProvider } from '../src/plant/providers/file.js';
import { checkRoute, RouteValidationError, validateRoute } from '../src/plant/schema.js';
import { findRoutesAcross, getProvider, getProviders, getRouteAcross, providerStatus, resetProviders } from '../src/plant/registry.js';
import { scoreRoute } from '../src/plant/match.js';
import type { PlantRoute } from '../src/contract.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const EXAMPLE = join(defaultRoutesDir(), 'fictional-harrow-ridge-to-kettle-brook.route.json');
const example = (): any => JSON.parse(readFileSync(EXAMPLE, 'utf8'));

test('schema: the example route and all 8 Backscatter routes validate with no warnings', () => {
  const c = checkRoute({ ...example(), id: 'file:x' });
  assert.ok(c.ok, c.errors.join('; '));
  assert.deepEqual(c.warnings, []);
  for (const s of BS_SCENARIOS) {
    const r = checkRoute(scenarioToRoute(s));
    assert.ok(r.ok, `${s.id}: ${r.errors.join('; ')}`);
    assert.deepEqual(r.warnings, [], `${s.id}: ${r.warnings.join('; ')}`);
  }
});

test('schema: clear errors for ordering, negative spans, duplicate ids, helix range, reel reversal', () => {
  const r = example();
  r.structures[0].spanFt = 10;
  r.structures[3].spanFt = -5;
  r.structures[5].id = r.structures[4].id;
  r.cable.helixFactorPct = 7;
  const c = checkRoute(r);
  assert.equal(c.ok, false);
  const all = c.errors.join('\n');
  assert.match(all, /structures\[3 P-3\]\.spanFt: must be 0 or more/);
  assert.match(all, /helixFactorPct must be 0 to 5/);
  const r2 = example();
  r2.structures[0].spanFt = 10;
  r2.structures[5].id = r2.structures[4].id;
  r2.bEnd.id = 'NOPE';
  const c2 = checkRoute(r2);
  assert.match(c2.errors.join('\n'), /spanFt must be 0 for the A-end origin/);
  assert.match(c2.errors.join('\n'), /used twice/);
  assert.match(c2.errors.join('\n'), /bEnd.id "NOPE" is not the last structure/);
  assert.throws(() => validateRoute(r2), (e: unknown) => e instanceof RouteValidationError && e.errors.length >= 3);
  // a reel cannot come back running the other way
  const g = scenarioToRoute(BS_SCENARIOS.find((s) => s.id === 'gainer'));
  const k = g.structures.findIndex((s) => s.splice?.id === 'SC-B');
  g.structures[k].splice!.markDir = 1;
  assert.match(checkRoute(g).errors.join('\n'), /reel R-2 comes back .* cannot reverse/);
});

test('schema: warnings for a low helix on stranded loose tube and marks that disagree with the spans', () => {
  const r = example();
  r.cable.helixFactorPct = 0.5;
  r.structures[20].spanFt += 150;
  const c = checkRoute(r);
  assert.ok(c.ok);
  assert.ok(c.warnings.some((w) => /Helix factor 0.5% is low for stranded loose tube/.test(w)));
  assert.ok(c.warnings.some((w) => /marks .* say .* the spans, sag and slack say/.test(w)));
});

test('backscatter: a faithful translation of BSRoute.layout', () => {
  for (const s of BS_SCENARIOS) {
    const r = scenarioToRoute(s);
    const L = BSRoute.layout(s);
    assert.equal(r.id, `bs:${s.id}`);
    assert.equal(r.provider, 'backscatter');
    assert.equal(r.cable.helixFactorPct, Math.round(s.cable.efl * 100 * 1e9) / 1e9);
    assert.equal(r.cable.sagPct, Math.round(s.cable.sag * 100 * 1e9) / 1e9);
    assert.deepEqual(r.cable.groupIndex, BSEngine.FIBER_TYPES[s.cable.fiberType].n);
    assert.equal(r.insidePlant.ifcFt, s.hut.ifcFt);
    assert.equal(r.insidePlant.entranceCoilFt, s.hut.entranceSplice.coilFt);
    assert.equal(r.structures.length, L.structures.length);
    const shown = new Set(s.marksShownAt);
    L.structures.forEach((o: any, i: number) => {
      const st = r.structures[i];
      assert.equal(st.id, o.id);
      assert.equal(st.spanFt, o.spanFt);
      if (i > 0) assert.equal(st.spanType, o.spanType === 'aerial' ? 'aerial' : 'ug');
      assert.equal(st.riserFt ?? 0, o.riserFt);
      assert.equal(st.slackFt ?? 0, o.slackFt);
      assert.equal(!!st.splice, !!o.splice && i > 0);
      if (o.splice && i > 0) assert.equal(st.splice!.coilFtEachSide, o.splice.coilFt, 'Backscatter coilFt is per side');
      assert.equal(!!st.patch, !!o.patch);
      assert.equal(st.x, o.x);
      assert.equal(st.y, o.y);
      // only the marks the as-built shows
      if (shown.has(o.id)) assert.equal(st.mark, o.trueMarkIn);
      else assert.equal(st.mark, undefined, `${s.id} ${o.id}: mark not shown on the as-built`);
    });
    assert.ok(!JSON.stringify(r).includes('"faults"'), 'the answer is not in the route');
  }
  const g = scenarioToRoute(BS_SCENARIOS.find((s) => s.id === 'gainer'));
  const scA = g.structures.find((s) => s.splice?.id === 'SC-A')!;
  assert.equal(scA.splice!.fiberTypeAfter, 'G657A1');
  assert.deepEqual(scA.splice!.groupIndexAfter, BSEngine.FIBER_TYPES.G657A1.n);
  assert.equal(scA.splice!.reelAfter, 'R-3');
});

test('backscatter provider: list, get, find', async () => {
  const p = new BackscatterProvider();
  assert.equal(p.ready, true);
  const list = await p.listRoutes();
  assert.equal(list.length, 8);
  assert.equal((await p.listRoutes('belfast')).length, 1);
  const r = await p.getRoute('bs:glaze');
  assert.equal(r.aEnd.name, 'North Augusta hut');
  assert.equal((await p.getRoute('glaze')).id, 'bs:glaze');
  await assert.rejects(p.getRoute('bs:nope'), /No Backscatter route/);
  // what a Backscatter .sor would carry in GenParams: cable ID, A and B locations
  const hits = await p.findRoutes({ cableId: 'F2', locationA: 'Gouldsboro hut', locationB: 'FDH-PH' });
  assert.equal(hits[0].id, 'bs:plowed-under');
  assert.ok((hits[0].matchScore as number) > 0.8, String(hits[0].matchScore));
  assert.match(hits[0].matchWhy as string, /cable ID "F2"/);
  assert.equal(hits[0].suggestDirection, 'A');
  const rev = await p.findRoutes({ locationA: 'FDH-AU2 (Minot Ave)', locationB: 'Lewiston hut' });
  assert.equal(rev[0].id, 'bs:gainer');
  assert.equal(rev[0].suggestDirection, 'B');
  assert.match(rev[0].matchWhy as string, /shot from the B end/);
});

test('match: scores are explainable parts, capped at 1', () => {
  const r = scenarioToRoute(BS_SCENARIOS[0]);
  const m = scoreRoute(r, { cableId: 'F1', fiberId: 'F1-004', locationA: 'Belfast hut', locationB: 'FDH-EB', text: 'east belfast' });
  assert.ok(m.score > 0.9 && m.score <= 1);
  for (const part of ['cable ID', 'fiber ID', 'location A', 'location B', 'text words']) assert.ok(m.why.includes(part), `${part} in ${m.why}`);
  assert.equal(scoreRoute(r, { cableId: 'ZZ9' }).score, 0);
});

test('file provider: example routes by default, ROUTES_DIR, rejected files listed with the reason', async () => {
  const ex = new FileProvider({ env: {} });
  assert.equal(ex.ready, true);
  assert.match(ex.status, /fictional example routes/);
  const list = await ex.listRoutes();
  assert.ok(list.some((r) => r.id === 'file:harrow-ridge-to-kettle-brook'));
  const r = await ex.getRoute('harrow-ridge-to-kettle-brook');
  assert.equal(r.provider, 'file');
  assert.equal(r.structures[0].lat, 44.61842);

  const dir = mkdtempSync(join(tmpdir(), 'bsx-routes-'));
  const good = example();
  good.id = 'good-one';
  writeFileSync(join(dir, 'good.route.json'), JSON.stringify(good));
  const bad = example();
  bad.id = 'bad-one';
  bad.structures[2].spanFt = -1;
  writeFileSync(join(dir, 'bad.route.json'), JSON.stringify(bad));
  writeFileSync(join(dir, 'broken.route.json'), '{ not json');
  writeFileSync(join(dir, 'lonely.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [] }));
  const p = new FileProvider({ env: { ROUTES_DIR: dir } });
  const ids = (await p.listRoutes()).map((x) => x.id);
  assert.deepEqual(ids, ['file:good-one']);
  assert.match(p.status, /1 route from/);
  assert.match(p.status, /3 files rejected/);
  const rej = p.rejected();
  assert.ok(rej.find((x) => x.file === 'bad.route.json')?.why.includes('spanFt: must be 0 or more'));
  assert.ok(rej.find((x) => x.file === 'lonely.geojson')?.why.includes('lonely.mapping.json'));
  const hit = await p.findRoutes({ cableId: 'F12', locationA: 'Harrow Ridge hut' });
  assert.equal(hit[0].id, 'file:good-one');
  const missing = new FileProvider({ env: { ROUTES_DIR: join(dir, 'nope') } });
  assert.equal(missing.ready, false);
  assert.match(missing.status, /does not exist/);
});

test('registry: PLANT_PROVIDERS, provider status, ranking across providers, id routing', async () => {
  resetProviders();
  const env = { PLANT_PROVIDERS: 'backscatter,file,vetro' } as NodeJS.ProcessEnv;
  const ps = getProviders(env);
  assert.deepEqual(ps.map((p) => p.name), ['backscatter', 'file', 'vetro']);
  const st = providerStatus(env);
  assert.equal(st.find((x) => x.name === 'vetro')?.ready, false);
  assert.match(st.find((x) => x.name === 'vetro')!.status, /not configured/);
  assert.equal(getProvider('backscatter', env).name, 'backscatter');
  assert.throws(() => getProvider('gis', env), /not enabled/);
  assert.throws(() => getProviders({ PLANT_PROVIDERS: 'backscatter,arcgis' } as NodeJS.ProcessEnv), /unknown provider arcgis/);
  const only = getProviders({ PLANT_PROVIDERS: 'file' } as NodeJS.ProcessEnv);
  assert.deepEqual(only.map((p) => p.name), ['file']);
  resetProviders();
  const ranked = await findRoutesAcross({ cableId: 'F12', locationA: 'Harrow Ridge hut', locationB: 'FDH-KB' }, env);
  assert.equal(ranked[0].id, 'file:harrow-ridge-to-kettle-brook');
  assert.ok(ranked.every((r, i) => i === 0 || (ranked[i - 1].matchScore as number) >= (r.matchScore as number)));
  const bs = await findRoutesAcross({ cableId: 'F9', locationA: 'Ellsworth POP' }, env);
  assert.equal(bs[0].id, 'bs:downeast-long-haul');
  const r: PlantRoute = await getRouteAcross('bs:first-light', env);
  assert.equal(r.provider, 'backscatter');
  assert.equal((await getRouteAcross('file:harrow-ridge-to-kettle-brook', env)).provider, 'file');
  await assert.rejects(getRouteAcross('vetro:abc', env), /VETRO (v3 )?unavailable: not configured: set VETRO_TOKEN/);
  await assert.rejects(getRouteAcross('nothing-like-this', env), /No route/);
  resetProviders();
});
