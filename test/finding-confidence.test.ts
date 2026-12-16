/**
 * The confidence follows the answer on a clean fiber that reaches (review 9): "no event reaches 0.15 dB, no clear
 * fault" is the answer there, not a doubt about it, so a clean PASS is not "low". Simulated shots only.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { sim } from './end-grid-cases.js';
import { testConfig, testCtx } from './service-doubles.js';

const front = { xM: 0, type: 'front' as const, lossDb: null, reflDb: -50 };
const endAt = (xM: number, reflDb: number | null) => ({ xM, type: 'end' as const, lossDb: null, reflDb });

for (const pulseNs of [100, 1000]) {
  test(`a clean ${pulseNs} ns fiber that reaches its expected length grades PASS without "low" confidence`, async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const bytes = sim([{ t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 }], pulseNs, 20000, (d) => [front, endAt(d(3000), -14.7)], 11);
    const st = (await analyzeBytes(ctx, bytes, 'clean.sor')).stored;
    const f = await findFault(ctx, { traceId: st.id, expectedLengthM: 3000 });
    assert.equal(f.reachesExpected, true);
    assert.equal(f.grade?.pass, true);
    assert.notEqual(f.confidence, 'low');
    assert.ok(!f.nextSteps.some((s) => /^Low confidence/.test(s)), f.nextSteps.join(' | '));
  });
}

test('a broken fiber keeps its confidence, and a cannot-tell answer stays low', async () => {
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  // a strong break whose own receiver tail hides the table's end: cannot tell
  const W = 30.6;
  const bytes = sim([{ t: 'fiber', len: 3000 }, { t: 'break', refl: -14.7 }], 300, 20000, (d) => [front, endAt(d(3000 + 6 * W), -14.7)], 11);
  const st = (await analyzeBytes(ctx, bytes, 'tail.sor')).stored;
  const f = await findFault(ctx, { traceId: st.id, expectedLengthM: 3000 + 6 * W });
  assert.equal(f.continuity, 'cannot_tell');
  assert.equal(f.confidence, 'low');
});
