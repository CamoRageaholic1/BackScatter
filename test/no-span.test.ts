/**
 * A trace with no fiber to grade (2.4.1): no far end and no event after the front panel, or its only event is the launch
 * cable's end. The grade said 422 span_invalid, which is for cable settings that do not fit the trace, though nobody had
 * given any. It is NOT GRADED with the reason; a setting that does not fit is still refused. Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkGradeArgs, gradeStored } from '../src/tools/workbench.js';
import { analyzeBytes, getStored } from '../src/tools/service.js';
import { defaultDeps } from '../src/tools/deps.js';
import { callTool } from '../src/tools/defs.js';
import { writeSor } from '../src/sor/write.js';
import { testConfig, testCtx } from './service-doubles.js';

const ctx = testCtx({}, defaultDeps(testConfig({})));

/** 100 ns, 1 m: plain fiber lit to the end of the record, nothing on it and no event table. */
async function plain(): Promise<string> {
  let s = 5;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5;
  const y = Array.from({ length: 4000 }, (_, x) => (x < 5 ? -10 : -20 - 0.0002 * x + 0.02 * r()));
  return (await analyzeBytes(ctx, writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, events: [], averagingTimeS: 30 }), 'p.sor')).stored.id;
}
/** The same trace with the events a test needs, as the analysis would leave them. */
async function withEvents(change: (t: any) => void): Promise<any> {
  const s = structuredClone(await getStored(ctx, await plain())) as any;
  change(s.trace);
  return s;
}
const front = { id: 'sor-1', source: 'sor', index: 1, xM: 0, type: 'front', lossDb: null, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: [] };
const bare = (t: any) => { t.events = [structuredClone(front)]; t.endM = null; t.launch = { detected: false, xM: 0 }; };
const onlyLaunch = (t: any) => {
  t.events = [structuredClone(front), { ...structuredClone(front), id: 'sor-2', index: 2, xM: 539, type: 'launch', reflDb: -45 }];
  t.endM = null; t.launch = { ...t.launch, detected: true, xM: 539, eventId: 'sor-2' };
};

describe('a trace with no fiber to grade is NOT GRADED, with a reason', () => {
  for (const [what, change] of [['no event after the front panel', bare], ['the only event is the launch cable end', onlyLaunch]] as const) {
    for (const a of [{}, { expected_length_m: 3000 }]) {
      it(`${what}${'expected_length_m' in a ? ', with an expected length' : ''}`, async () => {
        const s = await withEvents(change);
        checkGradeArgs(s, a);
        const g = await gradeStored(s, a);
        assert.equal(g.span, null);
        assert.equal(g.grade.notGraded, true, g.grade.summary);
        assert.equal(g.grade.pass, false);
        assert.match(g.grade.summary, /^NOT GRADED/);
        assert.ok(g.grade.reasons[0].length > 40, 'a reason');
        assert.doesNotMatch(g.grade.reasons.join(' '), /check the launch cable end and the receive cable start/);
        if ('expected_length_m' in a) assert.ok(g.grade.continuity, 'continuity is still answered');
      });
    }
  }
  it('a cable setting that does not fit the trace is still refused', async () => {
    for (const a of [{ launch_end: 'sor-999' }, { launch_end: 3900, receive_start: 100 }]) {
      const s = await withEvents(onlyLaunch);
      await assert.rejects(gradeStored(s, a), (e: any) => e.code === 'span_invalid');
      assert.throws(() => checkGradeArgs(s, a), (e: any) => e.code === 'span_invalid');
    }
  });
  it('the grade_trace tool answers it too, with no span', async () => {
    let s = 5;
    const y = Array.from({ length: 300 }, (_, x) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return x < 5 ? -10 : -20 - 0.0002 * x + (0.02 * s) / 0x7fffffff; });
    const { stored } = await analyzeBytes(ctx, writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, events: [], averagingTimeS: 30 }), 'q.sor');
    const r = await callTool('grade_trace', { trace_id: stored.id }, ctx, 'mcp');
    assert.ok(r.ok, JSON.stringify(r));
  });
});
