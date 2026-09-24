// VETRO v3 provider against a local FAKE VETRO v3 server (test/fake-vetro-v3.ts). The server implements only
// the documented read endpoints (docs/vetro-api-notes.md) over a FICTIONAL dataset: the Harrow Ridge example
// route turned into VETRO-shaped features (cable with start/end point assignments, poles, slack loops,
// network points, a splice closure, ducts over the UG spans, a chief office), plus a second cable, a decoy
// pole on another street and a slack loop that belongs to another cable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retryAfterToMs } from '../src/plant/http.js';
import { assertAllowed, RateLimiter, V3_ALLOWED, VetroNotAllowedError, VetroV3Client, VetroV3Provider } from '../src/plant/providers/vetro-v3.js';
import { runVetroCli } from '../src/plant/vetro-cli.js';
import { defaultRoutesDir } from '../src/plant/providers/file.js';
import { getProviders, resetProviders } from '../src/plant/registry.js';
import { validateRoute } from '../src/plant/schema.js';
import { buildCableModel } from '../src/plant/model.js';
import { locate } from '../src/locate/locate.js';
import { expectedDisplayM } from '../src/locate/forward.js';
import type { PlantRoute } from '../src/contract.js';
import { FAKE_TOKEN as TOKEN, L, feat, pt, routeToVetro, startFakeVetro, vids, type FakeVetro } from './fake-vetro-v3.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const EX: PlantRoute = validateRoute(JSON.parse(readFileSync(join(defaultRoutesDir(), 'fictional-harrow-ridge-to-kettle-brook.route.json'), 'utf8')));
const DEFAULTS = { helixFactorPct: 1.4, sagPct: 0.2, groupIndex: { 1310: 1.4676, 1550: 1.4682, 1625: 1.4686 }, fiberType: 'G652D', ifcFt: 120, entranceCoilFt: 50, riserFt: 30, spliceCoilFtTotal: 120, markTolPct: 1, slackFt: 75 };

// ---- the fictional dataset
const vid = vids();
const S = EX.structures;
// F12, digitized from B to A (the adapter orients it from its start point); HH-2's loop names its structure as parent
const H = routeToVetro(EX, { planId: 7, vid, cableId: 'F12', cableProps: { Name: 'Harrow Ridge feeder', 'Fiber Count': 96, 'Cable Type': 'SZ loose tube, lashed' }, digitizedBtoA: true, loopByParent: ['HH-2'] });
const FEATURES: any[] = H.features;
const byStruct = H.byStruct;
const F12 = H.cable;
// a pole in the same plan 300 ft off the line (another street)
FEATURES.push(feat(pt(S[10].lon!, S[10].lat! + 300 / 364000), { ID: 'P-900' }, { vetro_id: vid(), layer_id: L.pole, plan_id: 7, feature_type: 'pole' }));
// a second cable from FDH-KB: four poles and a pedestal (plan 8)
const last = S[S.length - 1];
const qIds: string[] = [];
const Q: Array<[number, number]> = [[last.lon!, last.lat!]];
for (let k = 1; k <= 5; k++) {
  const lon = last.lon! + k * 0.00072;
  const lat = last.lat! + k * 0.00002;
  Q.push([lon, lat]);
  const v = vid();
  qIds.push(v);
  if (k < 5) FEATURES.push(feat(pt(lon, lat), { ID: `Q-${k}` }, { vetro_id: v, layer_id: L.pole, plan_id: 8, feature_type: 'pole' }));
  else FEATURES.push(feat(pt(lon, lat), { ID: 'MST-9', Name: 'MST-9 (Kettle Brook Rd)', 'Point Type': 'Pedestal' }, { vetro_id: v, layer_id: L.np, plan_id: 8, feature_type: 'network_point' }));
}
const F13 = vid();
FEATURES.push(feat({ type: 'LineString', coordinates: Q }, { ID: 'F13', Name: 'Kettle Brook distribution', 'Fiber Count': 48, 'Cable Type': 'G.657.A1 48F loose tube' },
  { vetro_id: F13, layer_id: L.cable, plan_id: 8, feature_type: 'fiber_cable', start_point_vetro_id: byStruct.get('FDH-KB'), end_point_vetro_id: qIds[4], parent_line_vetro_ids: [] }));
// a slack loop drawn at P-10 whose parent is another cable (F13): not F12's slack
{
  const p10 = S.find((s) => s.id === 'P-10')!;
  FEATURES.push(feat(pt(p10.lon! - 0.00001, p10.lat!), { ID: 'SL-OTHER', 'Slack Length': 99 }, { vetro_id: vid(), layer_id: L.slack, plan_id: 7, feature_type: 'slack_loop', parent_vetro_id: F13 }));
}

let fake: FakeVetro;
before(async () => {
  fake = await startFakeVetro(FEATURES);
  // the documented shapes (API reference): circuit_details per requested feature, circuit_data per fiberpath
  fake.circuits = {
    details: (ids) => ids.map((v) => ({ vetro_id: v, fiberpaths: v === F12 ? [{ fiberpath_id: 501, type: 'circuit', ID: 'FP-HRG-KB-001', attributes: {} }, { fiberpath_id: 502, type: 'reserved', ID: 'FP-HRG-KB-002', attributes: {} }] : [] })),
    data: (ids) => [...ids.filter((x) => x === 501).map(() => ({
      fiberpath_id: 501, type: 'circuit', attributes: {},
      start_data: { type: 'equipment', vetro_id: '0000fake-0000-4000-8000-00000000f001', ID: 'FDP-2', port_number: 1, side: 'a', mappable_point_vetro_id: byStruct.get('HRG-HUT'), mappable_point_ID: 'HRG-HUT' },
      end_data: { type: 'equipment', vetro_id: '0000fake-0000-4000-8000-00000000f002', ID: 'SPL-KB-1', port_number: 3, side: 'a', mappable_point_vetro_id: byStruct.get('FDH-KB'), mappable_point_ID: 'FDH-KB' },
    })), ...ids.filter((x) => x === 502).map(() => ({
      // CircuitEndpointDataCable: a fiber number and side start / end
      fiberpath_id: 502, type: 'reserved', attributes: {},
      start_data: { type: 'equipment', vetro_id: '0000fake-0000-4000-8000-00000000f001', ID: 'FDP-2', port_number: 2, side: 'a', mappable_point_vetro_id: byStruct.get('HRG-HUT'), mappable_point_ID: 'HRG-HUT' },
      end_data: { type: 'cable', vetro_id: F12, ID: 'F12', fiber_number: 2, side: 'end', mappable_point_vetro_id: byStruct.get('FDH-KB'), mappable_point_ID: 'FDH-KB' },
    }))],
  };
  fake.materials = [{ id: 13, label: 'Fictional 48F G.657.A1 loose tube', description: null, unit_cost: 0.4, unit_cost_metric: 'foot', layer_id: L.cable, manufacturer_id: null, manufacturer: 'Fictional Cable Co', vendor_id: null, vendor: null, part_number: 'FC-48-A1', default_collection_ids: [], collection_ids: [], attribute_value: null, created_time: null, updated_time: null }];
});
after(() => fake.close());

// virtual clock so the 10-per-10-s budget does not slow the tests
function clock() {
  let t = 1_000_000;
  const waits: number[] = [];
  return { now: () => t, sleep: async (ms: number) => { waits.push(ms); t += ms; }, waits, advance: (ms: number) => { t += ms; } };
}
const logs: string[] = [];
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { VETRO_BASE_URL: fake.base, VETRO_TOKEN: TOKEN, VETRO_TOKEN_CLASS: 'personal', VETRO_DEFAULTS: JSON.stringify(DEFAULTS), ...extra };
}
function provider(extra: Record<string, string> = {}, c = clock()) {
  return new VetroV3Provider({ env: env(extra), now: c.now, sleep: c.sleep, log: (_l, m) => logs.push(m) });
}

test('v3: gated on the token; the registry uses v3 when a token is set and no mapping is', () => {
  const none = new VetroV3Provider({ env: {} });
  assert.equal(none.ready, false);
  assert.match(none.status, /set VETRO_TOKEN/);
  const p = provider();
  assert.equal(p.ready, true, p.status);
  assert.match(p.status, /personal class, budget 10 requests per 10 s/);
  assert.equal(new VetroV3Provider({ env: { VETRO_TOKEN: 'x' } }).cfg?.baseUrl.origin, 'https://api.vetro.io', 'the documented US server by default');
  assert.equal(new VetroV3Provider({ env: { VETRO_TOKEN: 'x', VETRO_BASE_URL: 'http://vetro.example' } }).ready, false, 'https only');
  resetProviders();
  assert.ok(getProviders({ PLANT_PROVIDERS: 'vetro', VETRO_TOKEN: TOKEN } as NodeJS.ProcessEnv)[0] instanceof VetroV3Provider);
  resetProviders();
  assert.ok(!(getProviders({ PLANT_PROVIDERS: 'vetro', VETRO_TOKEN: TOKEN, VETRO_MAPPING: '/nope.json' } as NodeJS.ProcessEnv)[0] instanceof VetroV3Provider));
  resetProviders();
  for (const x of [none, p]) assert.ok(!x.status.includes(TOKEN));
});

test('v3: the allowlist blocks every endpoint that is not a documented read, before sending', async () => {
  const p = provider();
  const c = p.client as VetroV3Client;
  assert.deepEqual(V3_ALLOWED.map(([m]) => m).filter((m) => m !== 'GET' && m !== 'POST'), []);
  fake.seen.length = 0;
  for (const [m, path] of [['GET', '/v3/features'], ['POST', '/v3/features/query'], ['POST', '/v3/plans'], ['POST', '/v3/features'], ['GET', '/v3/network/provisioning/abc'],
    ['GET', '/v3/plans/7/details'], ['GET', '/v3/export/plan'], ['GET', '/v3/rate_limit_doc'], ['DELETE', '/v3/features'], ['PATCH', '/v3/plans'], ['GET', '/v3/settings/../features']] as const) {
    await assert.rejects(c.request(m as any, path), VetroNotAllowedError, `${m} ${path}`);
    assert.throws(() => assertAllowed(m, path), VetroNotAllowedError);
  }
  for (const bad of ['/v3/features/templates/material/abc', '/v3/features/templates/material/1/../x', '/v3/features/templates/material/', '/v3/features/templates/labor/1', '/v3/features/templates/material/1,,2']) {
    assert.throws(() => assertAllowed('GET', bad), VetroNotAllowedError, bad);
  }
  assertAllowed('GET', '/v3/features/templates/material/13');
  assertAllowed('GET', '/v3/features/templates/material/1,2,3');
  assert.throws(() => assertAllowed('POST', '/v3/features/templates/material/13'), VetroNotAllowedError);
  assert.equal(fake.seen.length, 0, 'nothing reached the server');
  await assert.rejects(c.request('GET', '/v3/settings', { token: 'x' }), /never sent in a URL/);
  assert.equal(fake.seen.length, 0);
});

test('v3: the route built from VETRO matches the file route (order, spans, slack, splice, UG, risers) and locate agrees', async () => {
  const p = provider();
  const r = await p.getRoute(`vetro:${F12}`);
  assert.equal(r.provider, 'vetro');
  assert.deepEqual(r.structures.map((s) => s.id), EX.structures.map((s) => s.id), 'the decoy pole 300 ft off the line is not on the cable; the line digitized B to A is oriented from its start point');
  r.structures.forEach((s, i) => {
    const e = EX.structures[i];
    assert.ok(Math.abs(s.spanFt - e.spanFt) < 2, `${s.id} span ${s.spanFt} vs ${e.spanFt}`);
    assert.equal(s.slackFt ?? 0, e.slackFt ?? 0, `${s.id} slack`);
    if (i > 0) assert.equal(s.spanType, e.spanType, `${s.id} span type`);
    assert.equal(s.riserFt ?? 0, e.riserFt ?? 0, `${s.id} riser`);
    assert.equal(s.splice?.id, e.splice?.id, `${s.id} splice`);
    assert.equal(s.kind, e.kind, `${s.id} kind`);
    assert.equal(s.mark, e.mark);
    assert.equal(s.source?.provider, 'vetro');
  });
  const sp = r.structures.find((s) => s.splice)!;
  assert.equal(sp.splice!.coilFtTotal, 120);
  assert.ok(sp.splice!.reelAfter, 'the jump in the jacket marks across the closure is read as a new reel');
  assert.equal(r.aEnd.name, 'Harrow Ridge hut');
  assert.equal(r.cable.count, 96);
  assert.equal(r.cable.helixFactorPct, 1.4);
  const w = (r.meta?.importWarnings as string[]).join('\n');
  assert.match(w, /Helix factor of F12 not in VETRO: using 1\.4% from VETRO_DEFAULTS, calibrate against a known splice/);
  assert.match(w, /IFC length at the A end not in VETRO: using 120 ft from VETRO_DEFAULTS/);
  assert.match(w, /VETRO attribute slackLength = "Slack Length" \(auto: the only numeric slack-loop attribute/);
  assert.match(w, /1 slack loop within 25 ft of F12 has a parent_vetro_id that is another feature/);
  assert.match(w, /Splice closure on F12: SC-34 at P-34\. VETRO places it at this structure; these read endpoints do not say whether this fiber is spliced there or passes through/);
  const v: any = (r.meta as any).vetro;
  assert.ok(v.assumptions.some((a: any) => /structures in the plan more than 25 ft/.test(a.what) && a.value === '1'));
  assert.equal(new Set(v.assumptions.map((a: any) => JSON.stringify(a))).size, v.assumptions.length, 'assumptions listed once each');
  const shot = { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 };
  for (const g of [1500, 4100, 6200, 8800]) {
    const d = expectedDisplayM(EX, { groundFt: g }, shot);
    const a = locate({ route: EX, displayM: d, ...shot });
    const b = locate({ route: r, displayM: d, ...shot });
    assert.equal(b.where.spanFrom, a.where.spanFrom, `at ${g} ft`);
    assert.equal(b.where.spanTo, a.where.spanTo);
    assert.ok(Math.abs(a.groundFt - b.groundFt) < 3, `${a.groundFt} vs ${b.groundFt}`);
  }
});

test('v3: :rev builds the same cable from the B end', async () => {
  const p = provider();
  const f = await p.getRoute(`vetro:${F12}`);
  const r = await p.getRoute(`vetro:${F12}:rev`);
  assert.equal(r.id, `vetro:${F12}:rev`);
  assert.deepEqual(r.structures.map((s) => s.id), [...f.structures].reverse().map((s) => s.id));
  const mf = buildCableModel(f, { lambdaNm: 1550 });
  const mr = buildCableModel(r, { lambdaNm: 1550 });
  assert.ok(Math.abs(mf.totalGroundFt - mr.totalGroundFt) < 0.5);
  assert.equal(r.structures[1].spanType, f.structures[f.structures.length - 1].spanType);
  await assert.rejects(p.getRoute(`vetro:${F12}:sideways`), /only :rev/);
  await assert.rejects(p.getRoute('vetro:../x'), /route ids are/);
});

test('v3: attribute auto-detect is explicit, ambiguity is reported, VETRO_ATTRS overrides', async () => {
  fake.opts.extraSlackAttr = true;
  try {
    const amb = provider();
    const picks = await amb.attributePicks();
    const sl = picks.find((x) => x.key === 'slackLength')!;
    assert.equal(sl.name, null);
    assert.match(sl.how, /ambiguous: 2 attributes match/);
    const r = await amb.getRoute(`vetro:${F12}`);
    const w = (r.meta?.importWarnings as string[]).join('\n');
    assert.match(w, /VETRO attribute slackLength: ambiguous/);
    assert.match(w, /Slack loop length not in VETRO: using 75 ft from VETRO_DEFAULTS/);
    assert.equal(r.structures.find((s) => s.id === 'HH-1')?.slackFt, 75);
    const fixed = provider({ VETRO_ATTRS: JSON.stringify({ slackLength: 'Slack Length' }) });
    const r2 = await fixed.getRoute(`vetro:${F12}`);
    assert.equal(r2.structures.find((s) => s.id === 'HH-1')?.slackFt, 50);
    assert.ok(((r2.meta as any).vetro.attributes as any[]).some((a) => a.key === 'slackLength' && a.how === 'VETRO_ATTRS'));
  } finally {
    fake.opts.extraSlackAttr = false;
  }
  assert.equal(provider({ VETRO_ATTRS: '{"slackLen":"x"}' }).ready, false, 'unknown VETRO_ATTRS keys are refused');
});

test('v3: per-cable overrides win and are recorded without a default warning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bsx-v3-'));
  writeFileSync(join(dir, 'ov.json'), JSON.stringify({ F12: { helixFactorPct: 1.45, structures: { 'P-10': { riserFt: 12 } } } }));
  const r = await provider({ VETRO_ROUTE_OVERRIDES: join(dir, 'ov.json') }).getRoute(`vetro:${F12}`);
  assert.equal(r.cable.helixFactorPct, 1.45);
  assert.equal(r.structures.find((s) => s.id === 'P-10')?.riserFt, 12);
  assert.ok(!(r.meta?.importWarnings as string[]).some((x) => /Helix factor of F12 not in VETRO/.test(x)));
  assert.ok(((r.meta as any).vetro.assumptions as any[]).some((a) => /helix factor of F12/.test(a.what) && a.source === 'VETRO_ROUTE_OVERRIDES'));
});

test('v3: pagination with offset / limit, arrays form style, unit=imperial, the token only in the header', async () => {
  fake.seen.length = 0;
  const p = provider({ VETRO_PAGE_LIMIT: '10' });
  const r = await p.getRoute(`vetro:${F12}`);
  assert.equal(r.structures.length, EX.structures.length);
  const poleQ = fake.seen.filter((x) => x.path === '/v3/features/query' && /layer_ids=102%2C104%2C107/.test(x.query));
  assert.ok(poleQ.length >= 6, `paged: ${poleQ.length} requests`);
  assert.ok(poleQ.some((x) => /offset=50&limit=10/.test(x.query)));
  assert.ok(fake.seen.filter((x) => x.path === '/v3/features/query').every((x) => /unit=imperial/.test(x.query)));
  assert.ok(fake.seen.some((x) => /included_vetro_ids=[^&]+%2C[^&]+/.test(x.query)), 'comma separated and encoded as in the API reference example (plan_ids=1%2C2)');
  assert.ok(fake.seen.every((x) => !/[?&](plan_ids|layer_ids|included_vetro_ids)=[^&]*,/.test('?' + x.query)), 'no raw commas');
  assert.ok(fake.seen.every((x) => !/token/i.test(x.query)), 'never a token in the query string');
});

test('v3: client-side rate budget (personal 10 per 10 s) and 429 Retry-After', async () => {
  const c = clock();
  const stamps: number[] = [];
  const p = new VetroV3Provider({ env: env({ VETRO_PAGE_LIMIT: '5' }), now: c.now, sleep: c.sleep, fetchImpl: ((u: any, i: any) => { stamps.push(c.now()); return fetch(u, i); }) as typeof fetch });
  await p.getRoute(`vetro:${F12}`);
  assert.ok(stamps.length > 12, `${stamps.length} requests`);
  for (let i = 10; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 10] >= 10_000, 'never 11 requests inside 10 s');
  assert.ok(c.waits.reduce((a, b) => a + b, 0) > 10_000, 'it waited');
  const lim = new RateLimiter(200, 10_000, c.now, c.sleep);
  for (let i = 0; i < 200; i++) assert.equal(await lim.acquire(), 0, 'integration class: 200 per 10 s without waiting');
  // 429 with Retry-After: 3
  fake.opts.fail429 = 1;
  const c2 = clock();
  const q = provider({}, c2);
  const s: any = await q.client!.settings();
  assert.equal(s.preferred_currency, 'USD');
  assert.ok(c2.waits.some((w) => w >= 3000), `waited ${c2.waits.join(',')}`);
  fake.opts.fail429 = 0;
});

test('v3: the token never appears in errors, logs or thrown messages', async () => {
  logs.length = 0;
  const msgs: string[] = [];
  const wrong = new VetroV3Provider({ env: env({ VETRO_TOKEN: 'not-the-right-token-99' }), ...clock() });
  try { await wrong.client!.settings(); } catch (e) { msgs.push((e as Error).message); }
  fake.opts.echo500 = true;
  try { await provider().client!.settings(); } catch (e) { msgs.push((e as Error).message); }
  fake.opts.echo500 = false;
  assert.match(msgs[0], /HTTP 401/);
  assert.match(msgs[1], /HTTP 500/);
  assert.match(msgs[1], /\*\*\*/, 'echoed token redacted');
  const out: string[] = [];
  await runVetroCli(['status'], { provider: wrong, out: (x) => out.push(x) });
  for (const s of [...msgs, ...logs, ...out, provider().status]) assert.ok(!s.includes(TOKEN), `token leaked: ${s}`);
  assert.ok(logs.length > 0, 'retries were logged');
});

test('v3: a multi-cable path joins F12 and F13 at FDH-KB with a cable section each', async () => {
  const p = provider();
  const r = await p.getRoute(`vetro:path:${F12},${F13}`);
  assert.deepEqual(r.structures.map((s) => s.id), [...EX.structures.map((s) => s.id), 'Q-1', 'Q-2', 'Q-3', 'Q-4', 'MST-9']);
  const join = r.structures.find((s) => s.id === 'FDH-KB')!;
  assert.equal(join.slackFt, 40, 'the loop at the join is read by both cables and counted once');
  assert.equal(join.splice?.cableAfter?.name, 'F13');
  assert.equal(join.splice?.cableAfter?.fiberType, 'G657A1', 'from the cable type attribute');
  assert.equal(join.splice?.cableAfter?.count, 48);
  assert.ok((r.meta?.importWarnings as string[]).some((x) => /No splice closure recorded at FDH-KB where F12 meets F13/.test(x)));
  const m = buildCableModel(r, { lambdaNm: 1550 });
  assert.equal(m.cables.length, 2);
  const g = m.byId.get('Q-2')!.groundFt + 60;
  const shot = { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 };
  const loc = locate({ route: r, displayM: expectedDisplayM(r, { groundFt: g }, shot), ...shot });
  assert.equal(loc.where.cable, 'F13');
  assert.equal(loc.where.spanFrom, 'Q-2');
  // listed in either order along the strand, the path still joins
  const back = await p.getRoute(`vetro:path:${F13},${F12}`);
  assert.equal(back.structures[0].id, 'MST-9');
  await assert.rejects(p.getRoute(`vetro:path:${F12}`), /two or more/);
});

test('v3: list, find and the fiberpath helper', async () => {
  const p = provider();
  const all = await p.listRoutes();
  assert.deepEqual(all.map((x) => x.cableName).sort(), ['F12', 'F13']);
  assert.equal((await p.listRoutes('F13')).length, 1);
  const hits = await p.findRoutes({ cableId: 'F12', locationA: 'Harrow Ridge hut', locationB: 'FDH-KB' });
  assert.equal(hits[0].id, `vetro:${F12}`);
  assert.match(hits[0].matchWhy as string, /cable ID "F12"/);
  const rev = await p.findRoutes({ cableId: 'F12', locationA: 'FDH-KB (Kettle Brook Rd)', locationB: 'Harrow Ridge hut' });
  assert.equal(rev[0].suggestDirection, 'B');
  assert.match(rev[0].matchWhy as string, /:rev/);
  const fp = await p.fiberpathsThrough(F12);
  assert.equal(fp.fiberpaths.length, 2);
  assert.deepEqual(fp.fiberpaths[1].end, { type: 'cable', vetroId: F12, id: 'F12', side: 'end', fiber: 2, pointVetroId: byStruct.get('FDH-KB'), point: 'FDH-KB' });
  assert.equal(fp.fiberpaths[1].type, 'reserved');
  const cli: string[] = [];
  await runVetroCli(['paths', 'F12'], { provider: p, out: (x) => cli.push(x) });
  assert.match(cli.join('\n'), /501 FP-HRG-KB-001 \(circuit\): equipment FDP-2 port 1a at HRG-HUT to equipment SPL-KB-1 port 3a at FDH-KB/);
  assert.match(cli.join('\n'), /502 FP-HRG-KB-002 \(reserved\): .* to cable F12 fiber 2 \(end\) at FDH-KB/);
  assert.equal(fp.fiberpaths[0].id, 501);
  assert.equal(fp.fiberpaths[0].label, 'FP-HRG-KB-001');
  assert.deepEqual(fp.fiberpaths[0].end, { type: 'equipment', vetroId: '0000fake-0000-4000-8000-00000000f002', id: 'SPL-KB-1', port: 3, side: 'a', pointVetroId: byStruct.get('FDH-KB'), point: 'FDH-KB' });
  assert.equal(fp.fiberpaths[0].start?.point, 'HRG-HUT');
  assert.match(fp.note, /does not infer splice connectivity/);
});

test('v3: bsx vetro status / layers / cables / route', async () => {
  const p = provider();
  const run = async (args: string[]) => {
    const out: string[] = [];
    const code = await runVetroCli(args, { provider: p, out: (x) => out.push(x) });
    return { code, text: out.join('\n') };
  };
  const st = await run(['status']);
  assert.equal(st.code, 0);
  assert.match(st.text, /token OK/);
  const ly = await run(['layers']);
  assert.match(ly.text, /equipment_splice_closure/);
  assert.match(ly.text, /slackLength: "Slack Length"/);
  const cb = await run(['cables', 'f1']);
  assert.match(cb.text, /F12/);
  const rt = await run(['route', 'F12']);
  assert.equal(rt.code, 0, rt.text);
  for (const want of ['HRG-HUT', 'SC-', 'Values not from VETRO', 'helix factor of F12: 1.4  (VETRO_DEFAULTS)', 'Attributes used:', 'Warnings:']) assert.ok(rt.text.includes(want), `${want} in route output`);
  const js = await run(['route', F12, '--rev', '--json']);
  assert.equal(JSON.parse(js.text).structures[0].id, 'FDH-KB');
  assert.equal((await run(['route', 'NOPE'])).code, 1);
  const notReady = [] as string[];
  assert.equal(await runVetroCli(['status'], { env: {}, out: (x) => notReady.push(x) }), 2);
});

test('v3: Retry-After as seconds or an HTTP-date; a wait longer than the client allows stops instead of retrying early', async () => {
  assert.equal(retryAfterToMs('3'), 3000);
  assert.equal(retryAfterToMs(null), 0);
  assert.equal(retryAfterToMs('soon'), 0);
  const now = Date.parse('2026-09-24T12:00:00Z');
  assert.equal(retryAfterToMs('Thu, 24 Sep 2026 12:00:07 GMT', now), 7000);
  assert.equal(retryAfterToMs('Thu, 24 Sep 2026 11:00:00 GMT', now), 0);
  const c = clock();
  let calls = 0;
  const p = new VetroV3Provider({
    env: env(), now: c.now, sleep: c.sleep,
    fetchImpl: (async () => { calls++; return new Response(JSON.stringify({ message: 'slow down' }), { status: 429, headers: { 'retry-after': '3600', 'content-type': 'application/json' } }); }) as typeof fetch,
  });
  await assert.rejects(p.client!.settings(), /asks to wait 3600 s \(Retry-After\)/);
  assert.equal(calls, 1, 'no early retry');
});

test('v3: invalidate() (the webhook) drops cached feature pages; the next build reads VETRO again', async () => {
  const p = provider();
  await p.getRoute(`vetro:${F12}`);
  fake.seen.length = 0;
  await p.getRoute(`vetro:${F12}`);
  assert.equal(fake.seen.filter((x) => x.path === '/v3/features/query').length, 0, 'served from the cache');
  p.invalidate();
  await p.getRoute(`vetro:${F12}`);
  assert.ok(fake.seen.filter((x) => x.path === '/v3/features/query').length > 0, 'fetched again');
  assert.equal(fake.seen.filter((x) => x.path === '/v3/layers').length, 0, 'layers stay cached');
});

test('v3: organization-entered IDs and labels are cleaned once at the source (bidi, zero-width, control, length)', async () => {
  const { plain } = await import('../src/plant/providers/vetro-v3.js');
  assert.equal(plain('P-‮12​', 64), 'P-12');
  assert.equal(plain('  HH\n\t7  ', 64), 'HH 7');
  assert.equal(plain('x'.repeat(100), 64)?.length, 64);
  assert.equal(plain('​​', 64), undefined);
  assert.equal(plain(null, 64), undefined);
});

test('v3: attribute kinds come from the documented metadata (html_input_type, html_element, minimum, permitted_values)', async () => {
  const { attrType } = await import('../src/plant/providers/vetro-v3.js');
  assert.equal(attrType({ html_element: 'input', html_input_type: 'number' }), 'number');
  assert.equal(attrType({ html_element: 'input', html_input_type: 'text', minimum: 0 }), 'number');
  assert.equal(attrType({ html_element: 'textarea', html_input_type: null }), 'string');
  assert.equal(attrType({ html_element: 'select', permitted_values: ['Low', 'High'] }), 'string');
  assert.equal(attrType({ html_element: 'input', html_input_type: 'radio' }), 'string');
  assert.equal(attrType({ id: null }), 'unknown');
  assert.equal(attrType({ type: 'number' }), 'unknown', 'an undocumented field is not read');
  // a text attribute named like a slack length is not picked as the slack length
  const p = provider();
  const picks = await p.attributePicks();
  assert.equal(picks.find((x) => x.key === 'pointType')?.name, 'Point Type', 'a select is a text attribute');
});

test('v3: the cable material template (x-vetro.material_template_id) names the fiber type when the attributes do not', async () => {
  const vid2 = vids('0000mat0');
  const M = routeToVetro(EX, { planId: 9, vid: vid2, cableId: 'F99', cableProps: { 'Cable Type': 'loose tube' }, materialTemplateId: 13 });
  const N = routeToVetro(EX, { planId: 10, vid: vid2, cableId: 'F98', materialTemplateId: 77 });
  fake.features.push(...M.features, ...N.features);
  try {
    const r = await provider().getRoute(`vetro:${M.cable}`);
    assert.equal(r.cable.fiberType, 'G657A1');
    assert.match(r.cable.spec ?? '', /Fictional Cable Co FC-48-A1 Fictional 48F G\.657\.A1 loose tube/);
    assert.ok(((r.meta as any).vetro.assumptions as any[]).some((a) => /fiber type of F99/.test(a.what) && /material template 13/.test(a.source)));
    // a template VETRO answers 404 for (hidden or gone) is simply not used
    const r2 = await provider().getRoute(`vetro:${N.cable}`);
    assert.equal(r2.cable.fiberType, 'G652D');
    assert.ok(fake.seen.some((x) => x.path === '/v3/features/templates/material/77'));
  } finally {
    fake.features.splice(fake.features.length - M.features.length - N.features.length);
  }
});

test('v3: a role with no layer is reported; VETRO_LAYERS assigns layers by id', async () => {
  const none = provider({ VETRO_LAYERS: JSON.stringify({ closure: [999] }) });
  const miss = await none.missingRoles();
  assert.ok(miss.some((m) => /No VETRO layer among VETRO_LAYERS\.closure ids: no splice closures are read/.test(m)), miss.join('\n'));
  const r = await none.getRoute(`vetro:${F12}`);
  assert.ok(!r.structures.some((s) => s.splice), 'no closures without a closure layer');
  assert.ok((r.meta?.importWarnings as string[]).some((w) => /no splice closures are read from VETRO/.test(w)));
  const ok = provider({ VETRO_LAYERS: JSON.stringify({ closure: [L.closure] }) });
  assert.deepEqual(await ok.missingRoles(), []);
  assert.equal(provider({ VETRO_LAYERS: '{"closures":[1]}' }).ready, false, 'unknown role names are refused');
  assert.equal(provider({ VETRO_LAYERS: '{"closure":["x"]}' }).ready, false);
  const out: string[] = [];
  await runVetroCli(['layers'], { provider: none, out: (x) => out.push(x) });
  assert.match(out.join('\n'), /closure\s+\(none\)/);
});
