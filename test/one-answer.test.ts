/**
 * One answer never says two things (2.4.1). Simulated records only.
 *
 * - An end picked before the end of the light is judged with the trace: break never stands beside cannot tell.
 * - The event at an OTDR end marker the trace does not confirm is the far end, not a bad connector: NOT GRADED. A real bad
 *   connector before it still fails, and so does an event at the marker with a loss of its own.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { outcomeOf } from '../src/tools/finding.js';
import { gradeStored, gradeTrace } from '../src/tools/workbench.js';
import { analyzeBytes, getStored } from '../src/tools/service.js';
import { callTool } from '../src/tools/defs.js';
import { defaultDeps } from '../src/tools/deps.js';
import { writeSor } from '../src/sor/write.js';
import { continuityOf, continuityOfEnd } from '../src/trace/continuity.js';
import { testConfig, testCtx } from './service-doubles.js';

type Ev = NonNullable<Parameters<typeof writeSor>[0]['events']>[number];
const ctx = testCtx({}, defaultDeps(testConfig({})));

/** 100 ns, 0.2 dB/km, lit to the end of a 3,100 m record, with the OTDR's end marker and its open reflection at 3,000 m */
const lit = async (extra: Ev[] = [], dropAt?: number): Promise<string> => {
  let s = 77;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const y = Array.from({ length: 3100 }, (_, x) => (x < 5 ? -10 : -20 - 0.0002 * x - (dropAt !== undefined && x > dropAt ? 1 : 0) + (r() - 0.5) * 0.02));
  const events: Ev[] = [...extra, { distanceM: 3000, spliceLossDb: 0, reflectanceDb: -14.7, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' }];
  return (await analyzeBytes(ctx, writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, events, averagingTimeS: 30 }), 'one.sor')).stored.id;
};
const failed = (g: Awaited<ReturnType<typeof gradeTrace>>['grade']) => [...g.checks, ...g.events.flatMap((e) => e.checks)].filter((c) => c.pass === false).map((c) => `${c.name} at ${Math.round(c.xM ?? -1)}`);

describe('an unconfirmed OTDR end marker is not graded as a connector', () => {
  for (const exp of [3005, undefined]) {
    const a = exp === undefined ? {} : { expected_length_m: exp }, how = exp === undefined ? 'no expected length' : `expected ${exp} m`;
    it(`${how}: NOT GRADED`, async () => {
      const id = await lit(), t = (await getStored(ctx, id)).trace;
      assert.ok(t.events.some((e) => e.flags.includes('otdr-end-marker')), JSON.stringify(t.events));
      const { grade } = await gradeTrace(ctx, id, a);
      assert.deepEqual(failed(grade), []);
      assert.equal(grade.continuity, 'cannot_tell');
      assert.equal(grade.pass, false);
      assert.equal(grade.notGraded, true, grade.summary);
      assert.match(grade.reasons.join(' '), /The event at the OTDR's end marker, 3,000\.0 m \(sor-\d\), -14\.7 dB of reflectance, over the -35\.0 dB connector limit, is not graded/);
    });
    it(`${how}: a bad connector before the end still fails`, async () => {
      const id = await lit([{ distanceM: 1500, spliceLossDb: 1, reflectanceDb: -20, slopeDbPerKm: 0.2, isEnd: false, kind: 'reflective' }], 1500);
      const { grade } = await gradeTrace(ctx, id, a);
      assert.equal(grade.pass, false);
      assert.ok(!grade.notGraded, grade.summary);
      assert.ok(failed(grade).includes('reflectance at 1500') && failed(grade).includes('connector loss at 1500'), failed(grade).join());
      assert.ok(!failed(grade).some((f) => /at 3000/.test(f)), failed(grade).join());
    });
    it(`${how}: a bad connector listed at the marker, with a loss of its own, still fails`, async () => {
      const id = await lit([{ distanceM: 2999, spliceLossDb: 1.2, reflectanceDb: -20, slopeDbPerKm: 0.2, isEnd: false, kind: 'reflective' }], 2999);
      const { grade } = await gradeTrace(ctx, id, a);
      assert.equal(grade.pass, false);
      assert.ok(!grade.notGraded, grade.summary);
      assert.ok(failed(grade).includes('connector loss at 2999'), failed(grade).join());
    });
    it(`${how}: a loss measured at the marker itself still fails`, async () => {
      // (the analysis measures one where it sees light past the marker: loss-measured-on-trace. The loss an OTDR writes on
      // its end row is never read: it is no loss on the fiber.)
      const stored = await getStored(ctx, await lit());
      const events = stored.trace.events.map((e) => (e.flags.includes('otdr-end-marker') ? { ...e, lossDb: 1.2, flags: [...e.flags, 'loss-measured-on-trace'] } : e));
      const { grade } = await gradeStored({ ...stored, trace: { ...stored.trace, events } }, a);
      assert.equal(grade.pass, false);
      assert.ok(!grade.notGraded, grade.summary);
      assert.ok(failed(grade).includes('connector loss at 3000'), failed(grade).join());
    });
  }
});

describe('the outcome follows the trace', () => {
  it('a clean end picked before an OTDR end the trace does not confirm: cannot tell on both, no FAIL from it', async () => {
    const id = await lit(), stored = await getStored(ctx, id), exp = 9000;
    // (the pick: an engine end at 2,000 m that alone would read as a break)
    const pick = { ...stored.trace.events[0], id: 'eng-9', type: 'end' as const, source: 'engine' as const, xM: 2000, flags: ['engine-only'], role: undefined };
    assert.equal(continuityOfEnd(stored.trace, pick, exp), 'break');
    assert.equal(continuityOf(stored.trace, exp), 'cannot_tell');
    assert.equal(outcomeOf(stored.trace, pick, exp, null), 'end_of_fiber');
  });
  it('find_fault says cannot tell in every field', async () => {
    const r = (await callTool('find_fault', { trace_id: await lit(), units: 'm', expected_length_m: 9000 }, ctx, 'mcp')) as { output?: { data: Record<string, unknown> } };
    const d = r.output!.data;
    assert.equal(d.continuity, 'cannot_tell');
    assert.notEqual(d.outcome, 'break');
    assert.notEqual(d.outcome, 'reaches_expected');
  });
});
