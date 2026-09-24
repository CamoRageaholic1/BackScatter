/**
 * End to end with the real SOR, trace, plant and locate modules: a generated .sor goes in through the
 * REST API and the located span must pass BSRoute.judge.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config.js';
import { BSRoute, BS_SCENARIOS } from '../src/engine.js';
import { makeCases, type EvalCase } from '../src/eval/make-cases.js';
import { pickFor } from '../src/eval/run.js';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { KEY, multipart } from './service-doubles.js';

let dir = '';
let cases: EvalCase[] = [];
let app: FastifyInstance;
const auth = { authorization: `Bearer ${KEY}` };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bsx-e2e-'));
  cases = makeCases({ outDir: dir, scenarios: ['plowed-under', 'downeast-long-haul', 'gainer'] }).cases;
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent' });
  app = await buildApp({ config, deps: defaultDeps(config), logger: false });
});
after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const scn = (id: string) => BS_SCENARIOS.find((s: { id: string }) => s.id === id);

async function uploadAndAsk(c: EvalCase, note: string) {
  const bytes = new Uint8Array(readFileSync(join(dir, c.file)));
  const up = multipart({}, { name: c.file, data: bytes });
  const t = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, ...up.headers }, payload: up.body });
  assert.equal(t.statusCode, 201, t.body);
  const id = t.json().id;
  const r = await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: id, note } });
  assert.equal(r.statusCode, 200, r.body);
  return { trace: t.json(), ask: r.json() };
}

describe('end to end: upload a generated .sor, ask (deterministic), judge', () => {
  it('Plowed Under: the break lands in the right span', async () => {
    const c = cases.find((x) => x.scenario === 'plowed-under' && x.variant === 'ideal')!;
    const { trace, ask } = await uploadAndAsk(c, c.note);
    assert.equal(trace.trace.meta.cableId, 'F2');
    assert.equal(ask.deterministic, true);
    assert.equal(ask.location.route_id, 'bs:plowed-under');
    const j = BSRoute.judge(scn('plowed-under'), pickFor(ask.location));
    assert.equal(j.hit, true, `${ask.location.span_from} to ${ask.location.span_to} +${ask.location.offset_ft}: ${j.verdict}`);
    assert.equal(ask.location.span_from, 'P-96');
    assert.equal(ask.location.span_to, 'P-97');
    assert.match(ask.answer, /P-96/);
    assert.ok(!ask.answer.includes('\u2014'));
    assert.ok(ask.locate.jacket_mark, 'expected jacket mark is reported');
  });

  it('Downeast trap: unit IOR 1.4600 in the file is corrected, not taken at face value', async () => {
    const c = cases.find((x) => x.scenario === 'downeast-long-haul' && x.variant === 'trap-ior')!;
    const { trace, ask } = await uploadAndAsk(c, c.note);
    assert.equal(Number(trace.trace.meta.ior.toFixed(4)), 1.46);
    const j = BSRoute.judge(scn('downeast-long-haul'), pickFor(ask.location));
    assert.equal(j.hit, true, j.verdict);
    assert.ok(ask.warnings.some((w: string) => /IOR/.test(w)), 'warns about the IOR');
  });

  it('Gainer from the far end: shot from B, located at the pinched splice', async () => {
    const c = cases.find((x) => x.scenario === 'gainer' && x.variant === 'far-end')!;
    const { ask } = await uploadAndAsk(c, c.note);
    const j = BSRoute.judge(scn('gainer'), pickFor(ask.location));
    assert.equal(j.hit, true, j.verdict);
  });

  it('locate-fault returns the math trail, uncertainty and search window', async () => {
    const c = cases.find((x) => x.scenario === 'plowed-under' && x.variant === 'ideal')!;
    const t = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: readFileSync(join(dir, c.file)) });
    const r = await app.inject({ method: 'POST', url: '/v1/locate-fault', headers: auth, payload: { trace_id: t.json().id } });
    assert.equal(r.statusCode, 200, r.body);
    const j = r.json();
    assert.ok(j.result.corrections.length >= 5);
    assert.ok(j.result.uncertaintyFt.plus > 0);
    assert.ok(j.result.searchWindow.fromStructure);
    const s = await app.inject({ method: 'GET', url: `/v1/traces/${t.json().id}/samples?max=2000`, headers: auth });
    const bins = s.json().min.length;
    assert.ok(bins <= 2000 && bins > 1000, `bins ${bins}`);
    assert.equal(s.json().max.length, bins);
  });

  it('status shows the real providers with VETRO gated', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/status', headers: auth });
    const p = r.json().providers as Array<{ name: string; ready: boolean }>;
    assert.equal(p.find((x) => x.name === 'backscatter')?.ready, true);
    assert.equal(p.find((x) => x.name === 'vetro')?.ready, false);
    const routes = await app.inject({ method: 'GET', url: '/v1/routes', headers: auth });
    assert.ok(routes.json().routes.filter((x: { id: string }) => x.id.startsWith('bs:')).length >= 8);
  });
});
