/**
 * The owner's past-splitter warning (2026-11-28): every answer that reaches its expected length with the far end
 * past a splitter carries PAST_SPLITTER_WARNING, whether the proof is the far end's reflection or the backscatter,
 * and nothing else about the answer changes (verdict, grade, confidence). No other answer carries it. A splitter is what a
 * person labeled as one (the owner, 2026-12-23): without the label there is no warning.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault, PAST_SPLITTER_WARNING } from '../src/tools/finding.js';
import { analyzeBytes, setEventLabel } from '../src/tools/service.js';
import { isSplitter, reachesPastBackscatter, SPLITTER_STEP_DB } from '../src/trace/continuity.js';
import { allGridCases } from './end-grid-cases.js';
import { testConfig, testCtx } from './service-doubles.js';

async function answer(name: string, labeled = false) {
  const c = allGridCases().find((x) => x.name === name);
  assert.ok(c, 'the grid has the cell: ' + name);
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  const st = (await analyzeBytes(ctx, c.bytes(), 'splitter.sor')).stored;
  const launchM = st.trace.launch.detected && st.trace.launch.xM !== null ? st.trace.launch.xM : 0;
  if (labeled) await setEventLabel(ctx, st.id, st.trace.events.find((e) => e.type !== 'end' && (e.lossDb ?? 0) >= SPLITTER_STEP_DB)!.id, 'splitter');
  const f = await findFault(ctx, { traceId: st.id, expectedLengthM: Math.max(1, c.expectedEndM - launchM) });
  return { f, t: st.trace, exp: c.expectedEndM };
}

describe('the past-splitter warning', () => {
  it('a fiber reaching past a splitter on the backscatter: the warning, beside the budget the drop breaks', async () => {
    const { f, t, exp } = await answer('healthy behind a 1:32 splitter, 1000 ns', true);
    assert.equal(f.continuity, 'reaches');
    assert.equal(reachesPastBackscatter(t, exp), false);
    // (the other one: a labeled splitter has no loss limit of its own, and its drop is still over the budget of the span)
    assert.equal(f.warnings.length, 2); assert.ok(f.warnings.includes(PAST_SPLITTER_WARNING));
    assert.match(f.warnings.find((w) => w !== PAST_SPLITTER_WARNING)!, /The grade of this trace is FAIL: Span loss 18\.\d+ dB .* is over the 3\.60 dB budget\.$/);
    // (medium with the label, as on 7ee7d0d: the pick is the far end, under a grade that fails on the budget)
    assert.equal(f.confidence, 'medium');
  });

  it('a fiber reaching past a splitter on the far end\'s reflection alone: the same warning, once', async () => {
    const { f, t, exp } = await answer('healthy behind a 1:128 splitter, 1000 ns', true);
    assert.equal(f.continuity, 'reaches');
    assert.equal(reachesPastBackscatter(t, exp), true);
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

  it('a drop of a splitter\'s size nobody labeled is none: no warning, and the grade fails it', async () => {
    const { f } = await answer('healthy behind a 1:32 splitter, 1000 ns');
    assert.equal(f.continuity, 'reaches');
    assert.ok(!f.warnings.includes(PAST_SPLITTER_WARNING));
    assert.equal(f.outcome, 'event_of_concern');
    const ev = { id: 'sor-2', source: 'sor', index: 1, xM: 5000, type: 'nonreflective', lossDb: 7, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: [] } as any;
    assert.equal(isSplitter(ev), false);
    assert.equal(isSplitter({ ...ev, type: 'splitter', source: 'engine' }), false);
    assert.equal(isSplitter({ ...ev, role: 'splitter' }), true);
  });
});
