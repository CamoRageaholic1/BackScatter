/**
 * What the grade says when the trace does not settle where the fiber ends. Each case starts from the analysis of a simulated
 * 5 km fiber, and changes only what the analysis found at its end.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';
import { simShot } from '../src/multi/sim.js';
import { grade } from '../src/span/grade.js';
import { DEFAULT_PROFILE_ID, resolveProfile } from '../src/span/profiles.js';
import { defineSpan } from '../src/span/span.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { testConfig, testCtx } from './service-doubles.js';

const stored = async () => {
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  return (await analyzeBytes(ctx, simShot({ elements: [{ t: 'fiber', len: 2000 }, { t: 'event', loss: 0.05 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -45 }] }, { lambda: 1550, pulseNs: 100, seed: 4 }).bytes, 'e.sor')).stored;
};
const { trace: base, sor } = await stored();
const event = (xM: number, lossDb: number | null, more: Partial<TraceEvent> = {}): TraceEvent => ({ ...base.events[base.events.length - 1], id: 'sor-9', source: 'sor', xM, type: 'nonreflective', lossDb, lossSeDb: undefined, reflDb: null, saturated: false, flags: [], ...more } as TraceEvent);
const front = base.events.filter((e) => e.type === 'front');
const graded = (t: AnalyzedTrace) => grade(t, defineSpan(t, { sor }), resolveProfile(DEFAULT_PROFILE_ID), 1550, {});

describe('no end found: the last listed event is checked like any other', () => {
  const last = (e: TraceEvent, provenM: number) => graded({ ...base, endM: null, events: [...front, e], lightProvenToM: provenM, lightProvenAtM: provenM });
  it('over its limit with light proven past it: FAIL', () => {
    const g = last(event(3000, 1.5), 4500);
    assert.equal(g.pass, false); assert.equal(g.notGraded, undefined); assert.match(g.summary, /^FAIL.*splice loss at 3,000/);
  });
  it('over its limit, but it can be the end itself: NOT GRADED, and it says why', () => {
    for (const e of [event(3000, 1.5), event(3000, 0.1, { type: 'reflective', reflDb: -14.7 })]) {
      const g = last(e, 2990);
      assert.equal(g.notGraded, true, g.summary); assert.match(g.reasons[0], /last event in the list, sor-9 at 3,000.*reads over a limit/);
      assert.equal(/If it is a splitter/.test(g.reasons[0]), e.type === 'nonreflective', 'only where a loss is over');
    }
  });
  it('over its limit by less than its own noise: NOT GRADED, never left out', () => {
    for (const proven of [2990, 4500]) assert.equal(last(event(3000, 0.5, { lossSeDb: 0.4 }), proven).notGraded, true);
  });
  it('without a loss reading: NOT GRADED', () => assert.equal(last(event(3000, null), 2990).notGraded, true));
  it('within its limits: as before', () => assert.notEqual(last(event(3000, 0.1), 4500).summary.slice(0, 4), 'FAIL'));
  it('a 3.5 dB step can be a 1:2 splitter: with the label it is one, and nothing is held against it', () => {
    assert.match(last(event(3000, 3.5), 2990).reasons[0], /label it as one/);
    assert.ok(!/last event in the list/.test(last(event(3000, 3.5, { role: 'splitter' }), 2990).reasons.join(' ')));
  });
  it('a 7 dB step nobody named is no splitter by its size: NOT GRADED; labeled as one, nothing is held against it', () => {
    const g = last(event(3000, 7), 2990);
    assert.equal(g.notGraded, true, g.summary); assert.match(g.reasons[0], /last event in the list, sor-9 at 3,000.*reads over a limit/);
    assert.ok(!/last event in the list/.test(last(event(3000, 7, { role: 'splitter' }), 2990).reasons.join(' ')));
  });
});
