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
import { writeSor } from '../src/sor/write.js';
import { analyzeBytes } from '../src/tools/service.js';
import { addManualEvent, gradeTrace } from '../src/tools/workbench.js';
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
  it('any event under the OTDR\'s end marker with the light going on: NOT GRADED, whatever its type; a splitter or a loss by hand settles it', () => {
    const FLAGS = ['otdr-end-marker', 'light-continues'], drop = (more: Partial<TraceEvent> = {}) => event(2600, null, { flags: FLAGS, ...more });
    for (const e of [drop(), drop({ type: 'reflective', reflDb: -45 })]) {
      const g = at(e);
      assert.equal(g.notGraded, true, g.summary);
      assert.match(g.summary, /^NOT GRADED: the loss at the OTDR's end marker, 2,600(\.0)? m \(sor-9\), was not read\.$/);
      assert.match(g.reasons[0], /set its end mark here and gave no loss.*good or bad.*Shoot from the other end\. If the place is well before the end of the fiber, .*add the event by hand/);
    }
    assert.equal(at(drop({ type: 'splitter' })).pass, true);
    assert.equal(at(drop({ role: 'splitter' })).pass, true);
    assert.equal(at(drop({ lossDb: 0.1 })).pass, true);
    assert.equal(at(drop({ flags: ['otdr-end-marker'] })).pass, true);
    const byHand = (lossDb: number | null) => graded({ ...base, events: [...base.events, drop(), event(2600.5, lossDb, { id: 'man-1', source: 'manual' })].sort((a, b) => a.xM - b.xM) });
    assert.equal(byHand(0.1).pass, true, byHand(0.1).summary);
    assert.match(byHand(2).summary, /^FAIL/);
    assert.equal(byHand(null).notGraded, true);
  });
  it('the far end and the event at its marker are not meant', () => assert.equal(at(conn({ flags: ['otdr-end-marker'], xM: 4999 })).pass, true));
});

describe('the way by hand the reason names, well before the end, on a trace read from a file', () => {
  // 1 us, 25 km of fiber, a splice at 15 km where the OTDR set its end mark; the true end is on the trace
  const shot = (loss: number) => {
    let s = 9; const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff, g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
    const samplesDb = Array.from({ length: 14000 }, (_, k) => {
      const x = k * 2.5, port = -4 - 0.1 * Math.max(0, x - 100), f = x < 25000 ? -20 - 0.0002 * x - (x >= 15000 ? loss : 0) : -14 - 0.3 * (x - 25000);
      return 5 * Math.log10(10 ** (Math.max(port, f) / 5) + 10 ** (-34 / 5) * Math.abs(g()) + 1e-12);
    });
    return writeSor({ wavelengthNm: 1550, pulseNs: 1000, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 2.5, samplesDb, averagingTimeS: 30,
      events: [{ distanceM: 15000, spliceLossDb: null, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }] });
  };
  for (const [loss, want] of [[0.1, /^PASS/], [2, /^FAIL.*splice loss at 15/]] as const) it(`a ${loss} dB splice: NOT GRADED, then ${want} with the event added by hand`, async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({}))), id = (await analyzeBytes(ctx, shot(loss), 'm.sor')).stored.id;
    const say = async () => (await gradeTrace(ctx, id, { expected_length_m: 25000 })).grade.summary;
    assert.match(await say(), /^NOT GRADED: the loss at the OTDR's end marker/);
    await addManualEvent(ctx, id, 15000);
    assert.match(await say(), want);
  });
});
