/**
 * A step of 5 dB or more with no reflection that only the analysis found is a real loss as well as it can be a splitter: it is
 * graded as a splice, and only a person's label makes it a splitter. Before, 5.5 dB in the middle of 30 km read PASS. Simulated only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gradeSays } from '../src/span/grade.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes, setEventLabel } from '../src/tools/service.js';
import { gradeTrace } from '../src/tools/workbench.js';
import { testConfig, testCtx } from './service-doubles.js';

const LEN = 30000;
/** 1 us, 5 m, 1550 nm: 30 km with a drop at 15 km that the OTDR's table does not list (or does), and the end in the table. */
function shot(lossDb: number, listed = false): Uint8Array {
  let s = 9;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const y = Array.from({ length: 14000 }, (_, i) => {
    const x = i * 5, port = -4 - 0.1 * Math.max(0, x - 100);
    const fiber = x < LEN ? -20 - 0.0002 * x - (x >= LEN / 2 ? lossDb : 0) : -20 - 0.3 * Math.max(0, x - LEN - 100) + (x < LEN + 100 ? 6 : -40);
    return 5 * Math.log10(Math.abs(10 ** (Math.max(port, fiber) / 5) + 10 ** (-42 / 5) * g()) + 1e-12);
  });
  return writeSor({ wavelengthNm: 1550, pulseNs: 1000, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 5, samplesDb: y, averagingTimeS: 30, events: [
    ...(listed ? [{ distanceM: LEN / 2, spliceLossDb: lossDb, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: false, kind: 'nonreflective' as const }] : []),
    { distanceM: LEN, spliceLossDb: 0, reflectanceDb: -30, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' as const }] });
}

describe('a guessed splitter is graded as a splice', () => {
  const load = async (lossDb: number, listed = false) => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const st = (await analyzeBytes(ctx, shot(lossDb, listed), 'g.sor')).stored;
    const at = st.trace.events.find((e) => Math.abs(e.xM - LEN / 2) < 800)!;
    return { ctx, id: st.id, at, grade: async () => (await gradeTrace(ctx, st.id, { expected_length_m: LEN })).grade };
  };
  it('5.5 dB the OTDR does not list: FAIL with its place, and how to say it is a splitter', async () => {
    const { ctx, id, at, grade } = await load(5.5);
    assert.equal(at.type, 'splitter', 'the analysis still guesses');
    const g = await grade();
    assert.match(g.summary, /^FAIL/);
    assert.match(g.reasons[0], /at 14\.\d+ km: 5\.\d+ dB is over the 0\.30 dB splice limit: it can be a break or another bad place, a splice or a connector; check it there\. If this is a splitter, label it as one\./);
    assert.ok(g.reasons[0].indexOf('label it as one.') < 184, 'the advice survives the 200 characters of the CSV and the 240 of the MCP answer');
    assert.match(gradeSays(g)!.step, /splice limit\. It can be a break or another bad place, a splice or a connector; check it there\.$/);
    const f = await findFault(ctx, { traceId: id, expectedLengthM: LEN });
    assert.equal(f.outcome, 'event_of_concern');
    assert.equal(f.fault.event.id, at.id);
    assert.match(f.fault.why, /5\.\d+ dB drop, too large for a good splice or connector \(a break or another bad place, a splice or a connector: check it there; if it is a splitter, label it as one\), at 14\.\d+ km/);
    assert.doesNotMatch(`${g.reasons.join(' ')} ${f.fault.why}`, /re-splice it|splitter-size/);
  });
  it('a person\'s label decides: a splitter is not graded, a splice fails without the advice', async () => {
    const a = await load(5.5);
    await setEventLabel(a.ctx, a.id, a.at.id, 'splitter');
    const g = await a.grade();
    assert.equal(g.pass, true, g.summary);
    assert.match(g.notes.join(' '), /Splitter at 14\.\d+ km not graded/);
    const b = await load(5.5);
    await setEventLabel(b.ctx, b.id, b.at.id, 'splice');
    const h = await b.grade();
    assert.match(h.summary, /^FAIL/);
    assert.doesNotMatch(h.reasons[0], /label it as one/);
  });
  it('4.5 dB and a listed drop: a FAIL as before, without the advice', async () => {
    for (const x of [await load(4.5), await load(5.5, true)]) {
      const g = await x.grade();
      assert.match(g.summary, /^FAIL/);
      assert.doesNotMatch(g.reasons.join(' '), /label it as one/);
    }
  });
});
