/**
 * The owner's past-splitter warning (2026-11-28): every answer that reaches its expected length with the far end
 * past a splitter carries PAST_SPLITTER_WARNING, whether the proof is the far end's reflection or the backscatter,
 * and nothing else about the answer changes (verdict, grade, confidence). No other answer carries it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault, PAST_SPLITTER_WARNING } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { isSplitter, reachesByReflectionAlone, SPLITTER_STEP_DB } from '../src/trace/continuity.js';
import { allGridCases } from './end-grid-cases.js';
import { testConfig, testCtx } from './service-doubles.js';

async function answer(name: string) {
  const c = allGridCases().find((x) => x.name === name);
  assert.ok(c, 'the grid has the cell: ' + name);
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  const st = (await analyzeBytes(ctx, c.bytes(), 'splitter.sor')).stored;
  const launchM = st.trace.launch.detected && st.trace.launch.xM !== null ? st.trace.launch.xM : 0;
  const f = await findFault(ctx, { traceId: st.id, expectedLengthM: Math.max(1, c.expectedEndM - launchM) });
  return { f, t: st.trace, exp: c.expectedEndM };
}

describe('the past-splitter warning', () => {
  it('a fiber reaching past a splitter on the backscatter: the warning, and the confidence as without it', async () => {
    const { f, t, exp } = await answer('healthy behind a 1:32 splitter, 1000 ns');
    assert.equal(f.continuity, 'reaches');
    assert.equal(reachesByReflectionAlone(t, exp), false);
    assert.deepEqual(f.warnings, [PAST_SPLITTER_WARNING]);
    assert.equal(f.confidence, 'high');
  });

  it('a fiber reaching past a splitter on the far end\'s reflection alone: the same warning, once', async () => {
    const { f, t, exp } = await answer('healthy behind a 1:128 splitter, 1000 ns');
    assert.equal(f.continuity, 'reaches');
    assert.equal(reachesByReflectionAlone(t, exp), true);
    assert.equal(f.warnings.filter((w) => w === PAST_SPLITTER_WARNING).length, 1);
    // (R9: reaching on the reflection alone is no surer than a864fd0 made it, low)
    assert.equal(f.confidence, 'low');
  });

  it('no warning without a splitter, or on an answer that does not reach', async () => {
    const plain = await answer('healthy plain, 1000 ns');
    assert.equal(plain.f.continuity, 'reaches');
    assert.ok(!plain.f.warnings.includes(PAST_SPLITTER_WARNING));
    const notReached = await answer('healthy APC far end behind a 1:64 splitter, 100 ns');
    assert.notEqual(notReached.f.continuity, 'reaches');
    assert.ok(!notReached.f.warnings.includes(PAST_SPLITTER_WARNING));
  });

  it('a .sor has no splitter type: a listed non-reflective step of a splitter\'s size counts as one', () => {
    const ev = { id: 'sor-2', source: 'sor', index: 1, xM: 5000, type: 'nonreflective', lossDb: SPLITTER_STEP_DB, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: [] } as any;
    assert.equal(isSplitter(ev), true);
    assert.equal(isSplitter({ ...ev, lossDb: SPLITTER_STEP_DB - 0.1 }), false);
    assert.equal(isSplitter({ ...ev, source: 'engine' }), false);
    assert.equal(isSplitter({ ...ev, type: 'splitter', source: 'engine', lossDb: null }), true);
  });
});
