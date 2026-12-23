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
const graded = (t: AnalyzedTrace) => grade(t, defineSpan(t, { sor }), resolveProfile(DEFAULT_PROFILE_ID), 1550, {});

describe("an event of the OTDR's table past the end the trace shows", () => {
  const past = (e: TraceEvent) => graded({ ...base, events: [...base.events, e] });
  it('over its limit: no PASS, and both places are named', () => {
    assert.equal(graded(base).pass, true, graded(base).summary);
    const g = past(event(6000, 1.5));
    assert.equal(g.notGraded, true); assert.match(g.reasons[0], /lists an event at 6,000.*past the end of the fiber found/);
  });
  it('a 3.5 dB step can be a 1:2 splitter: with the label the PASS is back', () => {
    assert.match(past(event(6000, 3.5)).reasons[0], /label it as one/);
    assert.equal(past(event(6000, 3.5, { role: 'splitter' })).pass, true);
  });
  it('a 7 dB step nobody named is no splitter by its size: NOT GRADED', () => assert.equal(past(event(6000, 7)).notGraded, true));
  it("within its limits, found only by our own analysis, or labeled a splitter: the grade and its notes do not change", () => {
    for (const e of [event(6000, 0.1), event(6000, 1.5, { source: 'engine' }), event(6000, 1.5, { flags: ['beyond-end'] }), event(6000, 7, { role: 'splitter' })]) assert.deepEqual([past(e).summary, past(e).notes], [graded(base).summary, graded(base).notes]);
  });
});
