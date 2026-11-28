/**
 * End to end with the real SOR and trace modules: a generated .sor goes in through the REST API and the
 * reported finding must be at the simulated fault along the fiber (eval scoring: display distance and
 * distance past the launch cable, both within the case tolerance).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config.js';
import { makeCases, type EvalCase } from '../src/eval/make-cases.js';
import { buildApp } from '../src/http/app.js';
import { TraceStore } from '../src/store.js';
import { callTool } from '../src/tools/defs.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes, makeAnalyzer } from '../src/tools/service.js';
import { ctxOver, KEY, multipart } from './service-doubles.js';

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

/** Ask with the case's expected length, or without one (null: the same file asked about before keeps the length it was given). */
async function uploadAndAsk(c: EvalCase, note: string, expected = true) {
  const bytes = new Uint8Array(readFileSync(join(dir, c.file)));
  const up = multipart({}, { name: c.file, data: bytes });
  const t = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, ...up.headers }, payload: up.body });
  assert.equal(t.statusCode, 201, t.body);
  const id = t.json().id;
  const r = await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: id, note, expected_length_m: expected ? c.expectedLengthM : null } });
  assert.equal(r.statusCode, 200, r.body);
  return { trace: t.json(), ask: r.json() };
}

function assertHit(c: EvalCase, f: { display_m: number; past_launch_m: number }) {
  const e = c.expected;
  assert.ok(Math.abs(f.display_m - e.displayM) <= e.tolM, `display ${f.display_m} vs ${e.displayM} (+/- ${e.tolM})`);
  assert.ok(Math.abs(f.past_launch_m - e.pastLaunchM) <= e.tolM, `past launch ${f.past_launch_m} vs ${e.pastLaunchM} (+/- ${e.tolM})`);
}

describe('end to end: upload a generated .sor, ask (deterministic), score along the fiber', () => {
  it('Plowed Under: the break, past the launch cable, with the verdict and next steps', async () => {
    const c = cases.find((x) => x.scenario === 'plowed-under' && x.variant === 'ideal')!;
    const { trace, ask } = await uploadAndAsk(c, c.note);
    assert.equal(trace.trace.meta.cableId, 'F2');
    assert.equal(ask.deterministic, true);
    assert.equal(ask.finding.type, 'end');
    assertHit(c, ask.finding);
    assert.equal(ask.finding.launch_m, 1000);
    assert.equal(ask.grade?.pass, false, 'a break fails the fiber');
    assert.ok(ask.nextSteps.some((s: string) => /break/.test(s)));
    assert.match(ask.answer, /past the end of the launch cable/);
    assert.ok(!ask.answer.includes('—'));
    assert.equal(ask.location, undefined);
  });

  it('Downeast trap: unit IOR 1.4600 in the file; the display distance is what the unit shows', async () => {
    const c = cases.find((x) => x.scenario === 'downeast-long-haul' && x.variant === 'trap-ior')!;
    const { trace, ask } = await uploadAndAsk(c, c.note);
    assert.equal(Number(trace.trace.meta.ior.toFixed(4)), 1.46);
    assertHit(c, ask.finding);
  });

  it('Gainer from the far end: the pinched splice', async () => {
    const c = cases.find((x) => x.scenario === 'gainer' && x.variant === 'far-end')!;
    const { ask } = await uploadAndAsk(c, c.note);
    assertHit(c, ask.finding);
    assert.equal(ask.finding.type, 'nonreflective');
  });

  it('Gainer from the A end: the pick past a possible gainer is low confidence, names the gainer, and sends the tech to the other end', async () => {
    const c = cases.find((x) => x.scenario === 'gainer' && x.variant === 'ideal')!;
    const { ask } = await uploadAndAsk(c, c.note);
    assert.equal(ask.finding.confidence, 'low');
    const w = ask.warnings.find((x: string) => /^Possible gainer at /.test(x));
    assert.ok(w, ask.warnings.join(' / '));
    assert.match(w, /at \d[\d,]* ft \(-0\.\d\d dB\) past the end of the launch cable/, 'the warning names the gainer, its reading and its basis, in feet by default');
    assert.ok(ask.nextSteps.includes('Shoot from the other end and use the two-way average (Compare: The other end) to confirm.'), ask.nextSteps.join(' / '));
    assert.ok(!/G\.65\d/.test(JSON.stringify(ask)), 'no fiber types invented');
    // The tool output the model sees lists the gainer as an alternative candidate.
    const config = loadConfig({ AUTH_MODE: 'local', LOG_LEVEL: 'silent' }, { local: true });
    const deps = defaultDeps(config);
    const store = new TraceStore({ ttlMs: 3600_000, maxEntries: 10, maxBytes: 64 * 1024 * 1024, persistDir: null, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
    try {
      const ctx = ctxOver(config, store, deps, 'e2e');
      const { stored } = await analyzeBytes(ctx, new Uint8Array(readFileSync(join(dir, c.file))), c.file);
      const r = await callTool('find_fault', { trace_id: stored.id, expected_length_m: c.expectedLengthM }, ctx, 'agent');
      assert.ok(r.ok);
      const alts = (r.output.data.alternatives ?? []) as Array<{ event_id: string; display_m: number; why: string }>;
      const g = alts.find((a) => /possible gainer/.test(a.why));
      assert.ok(g && Math.abs(g.display_m - 1053) < 10, JSON.stringify(alts));
    } finally {
      store.close();
      await deps.close?.();
    }
  });

  it('without an expected length a break is still the answer, at medium confidence', async () => {
    const c = cases.find((x) => x.scenario === 'plowed-under' && x.variant === 'ideal')!;
    const { ask } = await uploadAndAsk(c, c.note, false);
    assertHit(c, ask.finding);
    assert.equal(ask.finding.confidence, 'medium');
    const s = await app.inject({ method: 'GET', url: `/v1/traces/${ask.traceId}/samples?max=2000`, headers: auth });
    const bins = s.json().min.length;
    assert.ok(bins <= 2000 && bins > 1000, `bins ${bins}`);
    assert.equal(s.json().max.length, bins);
  });

  it('status has no plant providers', async () => {
    const r = await app.inject({ method: 'GET', url: '/v1/status', headers: auth });
    assert.equal(r.json().providers, undefined);
  });
});
