import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BS_SCENARIOS } from '../src/engine.js';
import { makeCases, type EvalCase } from '../src/eval/make-cases.js';
import { isOneWayGainerCase, runEval } from '../src/eval/run.js';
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

  it('expect the fault along the fiber: display distance, past the launch cable, tolerance, expected length', () => {
    for (const c of cases) {
      const e = c.expected;
      assert.ok(e.displayM > 0 && e.pastLaunchM >= -1 && e.pastLaunchM <= e.displayM, c.id);
      assert.ok(e.tolM >= 10 && e.tolM >= 0.005 * e.displayM - 0.1, c.id);
      assert.ok(c.expectedLengthM >= e.pastLaunchM - 50, `${c.id}: the fault is inside the fiber`);
      assert.equal(c.expectedLengthM % 10, 0);
      assert.match(c.note, /Records say the fiber is about/);
      assert.ok(!('routeId' in c));
    }
    const ideal = cases.find((c) => c.scenario === 'plowed-under' && c.variant === 'ideal')!;
    const noLaunch = cases.find((c) => c.scenario === 'plowed-under' && c.variant === 'no-launch')!;
    assert.ok(Math.abs(ideal.expected.pastLaunchM - noLaunch.expected.pastLaunchM) < 1, 'the same fault, past the launch, with or without a launch cable');
    assert.ok(ideal.expected.displayM - noLaunch.expected.displayM > 900, 'the 1 km launch shows on the display distance');
  });
});

describe('eval baseline (deterministic find_fault, no LLM)', () => {
  it('hits every case but the one-way gainer shots (a dissimilar-fiber splice needs the fiber types or a second end)', async () => {
    const rep = await runEval({ mode: 'baseline', casesDir: join(dir, 'cases'), outDir: join(dir, 'out') });
    const misses = rep.results.filter((r) => !r.hit);
    const unexplained = misses.filter((r) => !(r.scenario === 'gainer' && r.variant !== 'far-end')).map((r) => `${r.case}: ${r.where} vs ${r.expected} (${r.verdict}${r.error ? ' ' + r.error : ''})`);
    assert.deepEqual(unexplained, [], 'baseline misses outside the known gainer cases');
    assert.ok(rep.results.find((r) => r.scenario === 'gainer' && r.variant === 'far-end')?.hit, 'from the far end the pinched splice is found');
    const s = rep.summaries[0];
    assert.equal(s.cases, cases.length);
    assert.ok(s.hits >= cases.length - 5, `${s.hits}/${s.cases}`);
    // Every one-way gainer miss is flagged honestly; nothing else is.
    const gainer = rep.results.filter(isOneWayGainerCase);
    assert.equal(gainer.length, 5);
    assert.deepEqual(gainer.filter((r) => !r.gainerFlagged).map((r) => r.case), [], 'each one-way gainer case says "Possible gainer" at low confidence');
    assert.deepEqual(s.falseGainerFlags, [], 'no gainer warning outside the gainer scenario');
    assert.equal(s.gainerFlagged, 5);
    assert.equal(s.gainerGate, true);
    assert.match(rep.markdown, /\| deterministic \| 5\/5 \| 0 \| pass \|/);
    assert.ok(existsSync(join(dir, 'out', 'latest-baseline.md')));
    assert.match(rep.markdown, /\| deterministic \| \d+ \| /);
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
