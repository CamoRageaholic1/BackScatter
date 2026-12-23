/**
 * What the grade says when the trace does not settle where the fiber ends. Each case starts from the analysis of a simulated
 * 5 km fiber, and changes only what the analysis found at its end.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { gradeStored } from '../src/tools/workbench.js';
import { testConfig, testCtx } from './service-doubles.js';

const stored = async () => {
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  return (await analyzeBytes(ctx, simShot({ elements: [{ t: 'fiber', len: 2000 }, { t: 'event', loss: 0.05 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -45 }] }, { lambda: 1550, pulseNs: 100, seed: 4 }).bytes, 'e.sor')).stored;
};
const { trace: base } = await stored();
const event = (xM: number, lossDb: number | null, more: Partial<TraceEvent> = {}): TraceEvent => ({ ...base.events[base.events.length - 1], id: 'sor-9', source: 'sor', xM, type: 'nonreflective', lossDb, lossSeDb: undefined, reflDb: null, saturated: false, flags: [], ...more } as TraceEvent);

describe('with no expected length the trace has to show the end itself', () => {
  const ask = async (change: Partial<AnalyzedTrace>, args = {}) => { const s = await stored(); return (await gradeStored({ ...s, trace: { ...s.trace, ...change } }, args)).grade; };
  const end = base.endM!;
  it('an end the trace shows: PASS, with and without the length', async () => {
    assert.equal((await ask({})).pass, true); assert.equal((await ask({}, { expected_length_m: 5000 })).pass, true);
  });
  it('an end the samples speak against, or past the proof of light: NOT GRADED, and the length is asked for', async () => {
    for (const c of [{ endDoubt: { endM: end, why: 'fiber-goes-on-past-end' as const } }, { lightProvenToM: 2500, lightProvenAtM: 2500, lightReflectedAtM: undefined, lastLightM: undefined }]) {
      const g = await ask(c as Partial<AnalyzedTrace>);
      assert.equal(g.notGraded, true, g.summary); assert.equal(g.continuity, 'cannot_tell'); assert.match(g.reasons[0], /does not show where the fiber ends.*Enter the expected length/);
    }
  });
  it('a fiber with a known splitter (typed, labeled, or a 5 dB step in the table) is left as it was', async () => {
    for (const e of [event(2000, 7), event(2000, 3, { type: 'splitter' }), event(2000, 3, { role: 'splitter' })]) {
      const g = await ask({ endDoubt: { endM: end, why: 'fiber-goes-on-past-end' } as AnalyzedTrace['endDoubt'], events: [...base.events, e].sort((x, y) => x.xM - y.xM) });
      assert.ok(!/does not show where the fiber ends/.test(g.reasons.join(' ')), g.summary);
    }
  });
  it('a failed check stays a FAIL', async () => {
    const g = await ask({ endDoubt: { endM: end, why: 'fiber-goes-on-past-end' } as AnalyzedTrace['endDoubt'], events: [...base.events, event(2000, 2)].sort((x, y) => x.xM - y.xM) });
    assert.match(g.summary, /^FAIL/);
  });
});
