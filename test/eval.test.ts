import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BS_SCENARIOS } from '../src/engine.js';
import { makeCases, type EvalCase } from '../src/eval/make-cases.js';
import { pickFor, runEval } from '../src/eval/run.js';
import { parseSor } from '../src/sor/parse.js';

let dir = '';
let cases: EvalCase[] = [];

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'bsx-eval-'));
  cases = makeCases({ outDir: join(dir, 'cases') }).cases;
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe('eval cases', () => {
  it('cover every scenario with the ideal shot and seeded variants', () => {
    for (const s of BS_SCENARIOS) {
      const mine = cases.filter((c) => c.scenario === s.id);
      assert.ok(mine.some((c) => c.variant === 'ideal'), s.id + ' ideal');
      assert.ok(mine.some((c) => c.variant === 'seed'), s.id + ' seed variant');
      assert.ok(mine.length >= 3, s.id + ' has variants');
    }
    assert.ok(cases.some((c) => c.variant === 'strand'));
    assert.ok(cases.some((c) => c.variant === 'wavelength'));
    assert.ok(cases.some((c) => c.variant === 'no-launch'));
    assert.ok(cases.some((c) => c.variant === 'far-end'));
    assert.ok(!cases.some((c) => c.scenario === 'first-light' && c.variant === 'no-launch'), 'no launch-less case when the fault is in the front dead zone');
  });

  it('write realistic GenParams and the Downeast IOR trap into the file', () => {
    const trap = cases.find((c) => c.variant === 'trap-ior');
    assert.ok(trap, 'Downeast trap case');
    const sor = parseSor(new Uint8Array(readFileSync(join(dir, 'cases', trap!.file))));
    assert.equal(Number(sor.fixed.groupIndex.toFixed(4)), 1.46);
    const ideal = cases.find((c) => c.scenario === 'plowed-under' && c.variant === 'ideal')!;
    const s2 = parseSor(new Uint8Array(readFileSync(join(dir, 'cases', ideal.file))));
    assert.equal(s2.general.cableId, 'F2');
    assert.equal(s2.general.fiberId, 'F2 001');
    assert.equal(s2.general.locationA, 'Gouldsboro hut');
    assert.match(ideal.note, /Rt 186/);
    assert.match(ideal.note, /1 km launch/);
    for (const c of cases) assert.ok(!c.note.includes('\u2014'), 'no em dashes in notes');
    const far = cases.find((c) => c.variant === 'far-end')!;
    const s3 = parseSor(new Uint8Array(readFileSync(join(dir, 'cases', far.file))));
    assert.equal(s3.general.locationB, 'Lewiston hut', 'far-end shot has the locations reversed');
  });

  it('maps a reported location to a judge pick', () => {
    assert.deepEqual(pickFor({ route_id: 'r', span_from: 'P-1', span_to: 'P-1', offset_ft: 0, structure: 'P-1', ground_ft: 100, confidence: 'high', explanation: '', source: 'model' }), { structure: 'P-1' });
    assert.deepEqual(pickFor({ route_id: 'r', span_from: 'P-1', span_to: 'P-2', offset_ft: 20, ground_ft: 120, confidence: 'high', explanation: '', source: 'model' }), { groundFt: 120 });
    assert.equal(pickFor(null), null);
  });
});

describe('eval baseline (deterministic locate_fault, no LLM)', () => {
  it('hits every generated case (BSRoute.judge)', async () => {
    const rep = await runEval({ mode: 'baseline', casesDir: join(dir, 'cases'), outDir: join(dir, 'out') });
    const misses = rep.results.filter((r) => !r.hit).map((r) => `${r.case}: ${r.where} vs ${r.expected} (${r.verdict}${r.error ? ' ' + r.error : ''})`);
    assert.deepEqual(misses, [], 'baseline misses');
    const s = rep.summaries[0];
    assert.equal(s.hitRate, 1);
    assert.equal(s.cases, cases.length);
    assert.equal(s.wrongRoute, 0);
    assert.ok((s.meanAbsErrorFt ?? 1e9) < 100, `mean error ${s.meanAbsErrorFt} ft`);
    assert.ok(existsSync(join(dir, 'out', 'latest-baseline.md')));
    assert.match(rep.markdown, /\| deterministic \| \d+ \| 100\.0%/);
  });
});

describe('eval mock (scripted fake model through the real tool loop)', () => {
  it('drives the loop with Chat Completions and Responses', async () => {
    for (const api of ['chat', 'responses'] as const) {
      const rep = await runEval({ mode: 'mock', api, models: ['mock-good', 'mock-forgets'], casesDir: join(dir, 'cases'), outDir: join(dir, 'out-mock'), filter: 'plowed-under', limit: 2 });
      const good = rep.summaries.find((x) => x.model === 'mock-good')!;
      assert.equal(good.hitRate, 1, api);
      assert.equal(good.fallbacks, 0);
      assert.equal(good.meanSteps, 2);
      assert.ok(good.meanInputTokens > 0);
      const forgets = rep.summaries.find((x) => x.model === 'mock-forgets')!;
      assert.equal(forgets.fallbacks, 2, 'forgetful model falls back on every case');
      assert.equal(forgets.hitRate, 1, 'and the fallback is still right');
    }
  });
});
