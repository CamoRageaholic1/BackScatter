/**
 * The sentence that says what a reaching rests on (shape and first test by the fix seat): it names a reflection only when that is the
 * proof, past the launch end and inside the allowance; else the last light the trace shows. Never "inside the allowance" for a shortfall
 * larger than it. The confidence stays low either way. Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { askFindingOf, templateAnswer } from '../src/agent/deterministic.js';
import { defaultDeps } from '../src/tools/deps.js';
import { compactFinding } from '../src/tools/compact.js';
import { describeEvent, findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { reachRestsOn, reachesPastBackscatter, shortfallData, shortWithinRecords } from '../src/trace/continuity.js';
import { L, shot } from './last-light-shot.js';
import { testConfig, testCtx } from './service-doubles.js';

const ctx = testCtx({}, defaultDeps(testConfig({})));
const stored = async (b: Uint8Array) => (await analyzeBytes(ctx, b, 'row.sor')).stored;

describe('the reflection a reaching is said to rest on', () => {
  it('is at the far end, never a connector on the way; the confidence stays low', async () => {
    let met = 0, others = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const st = await stored(shot({ nm: 850, pulseNs: 100, refl: -50, tailDbKm: 5, tailM: 400, connector: -30, seed }, L)), t = st.trace;
      if (!reachesPastBackscatter(t, L) || L - t.lightReflectedAtM! <= 50) continue;
      met++;
      assert.equal(reachRestsOn(t, L, 0)?.by, 'last-light');
      const f = await findFault(ctx, { traceId: st.id, expectedLengthM: L - (t.launch.detected ? t.launch.xM ?? 0 : 0) }), text = templateAnswer(f);
      assert.equal(f.continuity, 'reaches');
      assert.equal(f.confidence, 'low');
      assert.doesNotMatch(text, /shows the light reaching the far end/, text);
      assert.match(text, /(What|The trace looks like fiber to about [^.;]*?[\d.,]+ (m|km)[^;]*; what) looks like the last light is at [\d.,]+ (m|km)[^.]*?, but it can also be the instrument recovering from a reflection: confirm it from the far end before you rely on it\./, text);
      // (the same evidence, the same words where the model picked another event, at any confidence)
      for (const e of t.events.filter((x) => x.type !== 'front' && x.id !== f.fault.event.id)) {
        const other = askFindingOf(compactFinding(await describeEvent(ctx, { traceId: st.id, eventId: e.id, expectedLengthM: L - (t.launch.detected ? t.launch.xM ?? 0 : 0) })).data, 'model', 'medium');
        assert.doesNotMatch(JSON.stringify(other), /last light the trace shows/);
        if (/last light/.test(JSON.stringify(other))) others++;
      }
    }
    assert.ok(met > 0, 'the shape is met');
    assert.ok(others > 0, 'the other events are met');
  });
  const t0 = { meta: { pulseNs: 100, ior: 1.4682, spacingM: 1, rangeM: 5000 }, events: [{ id: 'e', type: 'end', source: 'engine', xM: 1000, flags: [], reflDb: null, saturated: false }], engineEvents: [], endM: 1000, lightProvenToM: 700, lightProvenAtM: 690 };
  const at = (o: object, exp = 1000, launchM = 0) => reachRestsOn({ ...t0, ...o } as never, exp, launchM);
  it('names no reflection at or before the launch end, however close the expected end is', () => {
    const short = { events: [{ ...t0.events[0], xM: 540 }], endM: 540, lightProvenToM: undefined, lightProvenAtM: undefined, lastLightM: 541 };
    assert.deepEqual(at({ ...short, lightReflectedAtM: 495 }, 540, 500), { by: 'last-light', atM: 541 });
    assert.deepEqual(at({ ...short, lightReflectedAtM: 505 }, 540, 500), { by: 'last-light', atM: 541 });
    assert.deepEqual(at({ ...short, lightReflectedAtM: 538 }, 540, 500), { by: 'reflection', atM: 538 });
  });
  it('gives an allowance only for a shortfall inside it', () => {
    const s = (r: number) => shortWithinRecords({ ...t0, lightReflectedAtM: r, lastLightM: r } as never, 1000, 0);
    assert.deepEqual(s(960), { shortM: 40, endM: 960, allowedM: 50 });
    assert.equal(s(995), null);
    assert.equal(shortWithinRecords({ ...t0, lightReflectedAtM: 400, lastLightM: 998 } as never, 1000, 0), null);
  });
  it('as data, the shortfall comes from the last light or not at all, never from a connector on the way', () => {
    const d = (r: number, last?: number) => shortfallData({ ...t0, lightReflectedAtM: r, lastLightM: last } as never, 1000, 0);
    assert.deepEqual(d(960, 960), { shortM: 40, allowedM: 50 });
    assert.deepEqual(d(400, 960), { shortM: 40, allowedM: 50 });
    assert.equal(d(400, 998), null);
    assert.equal(d(995, 995), null);
  });
});
