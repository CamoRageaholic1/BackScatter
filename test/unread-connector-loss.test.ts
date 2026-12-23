/**
 * A listed reflection inside the span whose loss was not read gives no PASS. Each case starts from the analysis of a simulated
 * 5 km fiber and adds one event.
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

describe('a listed reflection inside the span with no loss reading', () => {
  const at = (e: TraceEvent) => graded({ ...base, events: [...base.events, e].sort((a, b) => a.xM - b.xM) });
  const conn = (more: Partial<TraceEvent> = {}) => event(4800, null, { type: 'reflective', reflDb: -45, ...more });
  it('within its reflectance limit: NOT GRADED, and the place is named', () => {
    const g = at(conn());
    assert.equal(g.notGraded, true); assert.match(g.summary, /^NOT GRADED: the loss of the connector at 4,800(\.0)? m \(sor-9\) could not be measured\.$/);
  });
  it('over its reflectance limit: still a FAIL', () => assert.match(at(conn({ reflDb: -20 })).summary, /^FAIL/));
  it('with a loss reading, a ghost, or no reflection: as before', () => {
    for (const e of [conn({ lossDb: 0.2 }), conn({ flags: ['possible-ghost'] }), event(4800, null)]) assert.equal(at(e).pass, true, at(e).summary);
  });
  it('a zero the analysis writes where events are too close together is no reading; a zero without that flag is one', () => {
    const g = at(conn({ lossDb: 0, flags: ['close-events', 'engine-only'] }));
    assert.equal(g.notGraded, true); assert.match(g.summary, /could not be measured\.$/);
    assert.equal(at(conn({ lossDb: 0 })).pass, true);
    assert.match(at(conn({ lossDb: 1.2, flags: ['close-events'] })).summary, /^FAIL/);
  });
  it('the far end and the event at its marker are not meant', () => assert.equal(at(conn({ flags: ['otdr-end-marker'], xM: 4999 })).pass, true));
});
