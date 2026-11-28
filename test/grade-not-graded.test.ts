/**
 * A grade with no graded check is "not graded", never "PASS: 0 checks". The default profile has no limits
 * at 1490 or 1650 nm, so a plain fiber there (no events in the span) grades nothing. Simulated shots only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deterministicAsk } from '../src/agent/deterministic.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { fiberFile, gradeTrace } from '../src/tools/workbench.js';
import { testConfig, testCtx } from './service-doubles.js';

const plain = (lenM: number) => ({ elements: [{ t: 'fiber', len: lenM }, { t: 'end', refl: -14.7 }] });

describe('nothing graded is not a pass', () => {
  for (const lambda of [1490, 1650]) {
    it(`${lambda} nm plain fiber: NOT GRADED, no verdict in the finding, no PASS in the report`, async () => {
      const ctx = testCtx({}, defaultDeps(testConfig({})));
      const id = (await analyzeBytes(ctx, simShot(plain(5000), { lambda, pulseNs: 100, seed: 2 }).bytes, 'g.sor')).stored.id;
      const g = await gradeTrace(ctx, id, {});
      assert.equal(g.grade.checks.filter((c) => c.pass !== null).length, 0, 'the default profile grades nothing here');
      assert.equal(g.grade.notGraded, true);
      assert.equal(g.grade.pass, false);
      assert.match(g.grade.summary, /^NOT GRADED: no check could be graded/);
      assert.doesNotMatch(g.grade.summary, /PASS/);
      const f = await findFault(ctx, { traceId: id, expectedLengthM: 5000 });
      assert.equal(f.grade, null, 'no verdict rather than PASS: 0 checks');
      assert.equal(f.outcome, 'reaches_expected');
      const a = await deterministicAsk(ctx, { traceId: id, expectedLengthM: 5000 });
      assert.doesNotMatch(a.answer, /PASS/);
      const csv = Buffer.from((await fiberFile(ctx, id, 'csv')).bytes).toString();
      assert.match(csv, /distance/i, 'the events CSV');
      assert.doesNotMatch(csv, /PASS/);
      // a break is still a FAIL there: the ends-short check needs no profile limit
      const b = await findFault(ctx, { traceId: id, expectedLengthM: 9000 });
      assert.equal(b.outcome, 'break');
      assert.equal(b.grade?.pass, false);
    });
  }

  it('control: 1550 nm, the same fiber, still PASS on its graded checks', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const id = (await analyzeBytes(ctx, simShot(plain(5000), { lambda: 1550, pulseNs: 100, seed: 2 }).bytes, 'g.sor')).stored.id;
    const g = await gradeTrace(ctx, id, {});
    assert.equal(g.grade.pass, true);
    assert.equal(g.grade.notGraded, undefined);
    assert.match(g.grade.summary, /^PASS: [1-9]/);
  });
});
