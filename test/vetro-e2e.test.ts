/**
 * The whole loop the service exists for, with VETRO as the only plant source:
 *   an engine-simulated .sor is uploaded, analyzed, matched to a cable in a (FAKE) VETRO v3 tenant by
 *   its cable ID and A/B locations, the route is built live from VETRO features, and the break is
 *   located and judged against the scenario's ground truth with BSRoute.judge.
 * The tenant holds every Backscatter scenario as VETRO-shaped features (test/fake-vetro-v3.ts). Values
 * VETRO does not store (helix factor, group index, IFC, risers, closure coil, a fiber-type change at a
 * splice) come from a VETRO_ROUTE_OVERRIDES file, exactly as a manager would supply them.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { PlantRoute } from '../src/contract.js';
import { loadConfig } from '../src/config.js';
import { BSRoute, BS_SCENARIOS } from '../src/engine.js';
import { makeCases, type EvalCase } from '../src/eval/make-cases.js';
import { pickFor } from '../src/eval/run.js';
import { buildApp } from '../src/http/app.js';
import { BackscatterProvider } from '../src/plant/providers/backscatter.js';
import { resetProviders } from '../src/plant/registry.js';
import { defaultDeps } from '../src/tools/deps.js';
import { FAKE_TOKEN, routeToVetro, startFakeVetro, straightCoords, vids, type FakeVetro } from './fake-vetro-v3.js';
import { KEY, multipart } from './service-doubles.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

let dir = '';
let cases: EvalCase[] = [];
let app: FastifyInstance;
let fake: FakeVetro;
const cableOf = new Map<string, string>();   // scenario route id -> VETRO cable vetro_id
const auth = { authorization: `Bearer ${KEY}` };

/** The per-cable values a manager would put in VETRO_ROUTE_OVERRIDES for this as-built. */
function overridesFor(r: PlantRoute): Record<string, unknown> {
  const structures: Record<string, Record<string, unknown>> = {};
  r.structures.forEach((s, i) => {
    const o: Record<string, unknown> = {};
    if (i > 0 && i < r.structures.length - 1) o.riserFt = s.riserFt ?? 0;
    if (s.patch) o.patch = true;
    if (s.splice) {
      o.spliceCoilFtTotal = s.splice.coilFtTotal ?? 2 * (s.splice.coilFtEachSide ?? s.splice.coilFt ?? 0);
      if (s.splice.reelAfter) o.reelAfter = s.splice.reelAfter;
      if (s.splice.fiberTypeAfter) o.fiberTypeAfter = s.splice.fiberTypeAfter;
      if (s.splice.groupIndexAfter) o.groupIndexAfter = s.splice.groupIndexAfter;
    }
    if (Object.keys(o).length) structures[s.id] = o;
  });
  const c = r.cable;
  return {
    helixFactorPct: c.helixFactorPct, sagPct: c.sagPct, groupIndex: c.groupIndex, fiberType: c.fiberType, markTolPct: c.markTolPct,
    ...(c.helixTolPct !== undefined ? { helixTolPct: c.helixTolPct } : {}),
    ifcFt: r.insidePlant.ifcFt, entranceCoilFt: r.insidePlant.entranceCoilFt ?? 0,
    ...(r.insidePlant.bIfcFt !== undefined ? { bIfcFt: r.insidePlant.bIfcFt } : {}),
    ...(r.insidePlant.bEntranceCoilFt !== undefined ? { bEntranceCoilFt: r.insidePlant.bEntranceCoilFt } : {}),
    structures,
  };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bsx-vetro-e2e-'));
  cases = makeCases({ outDir: dir }).cases.filter((c) => c.variant === 'ideal' || c.variant === 'far-end');
  const bs = new BackscatterProvider();
  const vid = vids('0000e2e0');
  const features: any[] = [];
  const overrides: Record<string, unknown> = {};
  let i = 0;
  for (const s of await bs.listRoutes()) {
    const r = await bs.getRoute(s.id);
    const cableId = r.cable.name.split(/\s+/)[0];
    // each scenario is its own plan, laid out due east on its own parallel (the scenarios are drawn schematically)
    const v = routeToVetro(r, { planId: 100 + i, vid, cableId, coords: straightCoords(r, [-69.5, 44.0 + 0.1 * i]), cableProps: { 'Fiber Count': r.cable.count ?? null } });
    features.push(...v.features);
    cableOf.set(r.id, v.cable);
    overrides[v.cable] = overridesFor(r);
    i++;
  }
  fake = await startFakeVetro(features);
  writeFileSync(join(dir, 'overrides.json'), JSON.stringify(overrides));
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', PLANT_PROVIDERS: 'vetro', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  resetProviders();
  const base: NodeJS.ProcessEnv = { VETRO_BASE_URL: fake.base, VETRO_TOKEN: FAKE_TOKEN, VETRO_TOKEN_CLASS: 'integration', VETRO_ROUTE_OVERRIDES: join(dir, 'overrides.json') };
  app = await buildApp({ config, deps: defaultDeps(config, base), logger: false });
});
after(async () => {
  await app?.close();
  await fake?.close();
  resetProviders();
  rmSync(dir, { recursive: true, force: true });
});

const scn = (id: string) => BS_SCENARIOS.find((s: { id: string }) => s.id === id);

async function run(c: EvalCase) {
  const bytes = new Uint8Array(readFileSync(join(dir, c.file)));
  const up = multipart({}, { name: c.file, data: bytes });
  const t = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, ...up.headers }, payload: up.body });
  assert.equal(t.statusCode, 201, t.body);
  const r = await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: t.json().id, note: c.note } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}

describe('end to end through VETRO v3: .sor in, pole and span out, the plant read live from VETRO', () => {
  it('the tenant is read-only from here: only allowlisted GET and POST read calls reached it', async () => {
    const st = await app.inject({ method: 'GET', url: '/v1/status', headers: auth });
    const v = st.json().providers.find((p: any) => p.name === 'vetro');
    assert.equal(v.ready, true, v.status);
    assert.match(v.status, /VETRO v3/);
  });

  it('every scenario shot (ideal, and from the far end where the scenario has one) lands in the right span', async () => {
    const misses: string[] = [];
    for (const c of cases) {
      const ask = await run(c);
      const loc = ask.location;
      const want = cableOf.get(c.routeId);
      if (!loc || !String(loc.route_id).startsWith(`vetro:${want}`)) {
        misses.push(`${c.id}: matched ${loc?.route_id ?? 'nothing'}, wanted vetro:${want}`);
        continue;
      }
      const j = BSRoute.judge(scn(c.scenario), pickFor(loc));
      if (!j.hit) misses.push(`${c.id}: ${loc.span_from} to ${loc.span_to} +${loc.offset_ft} ft (${j.verdict}); expected ${c.expected.spanFrom} to ${c.expected.spanTo}`);
      assert.ok(!String(ask.answer).includes('\u2014'), 'no em dash in the answer');
      assert.ok((ask.warnings ?? []).some((w: string) => /as-built was built from VETRO with \d+ warnings?/.test(w)), `${c.id}: the VETRO assumptions are flagged: ${JSON.stringify(ask.warnings)}`);
    }
    assert.deepEqual(misses, [], misses.join('\n'));
    assert.ok(cases.length >= 9, `${cases.length} cases`);
    const bad = fake.seen.filter((x) => !(
      (x.method === 'GET' && ['/v3/settings', '/v3/layers', '/v3/plans', '/v3/features/query'].includes(x.path)) ||
      (x.method === 'POST' && ['/v3/network/circuit_details', '/v3/network/circuit_data', '/v3/network/terminals'].includes(x.path))
    ));
    assert.deepEqual(bad, []);
    assert.ok(fake.seen.every((x) => !x.query.includes(FAKE_TOKEN)), 'the token never in a URL');
  });
});
