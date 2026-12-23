/**
 * The sentence that says what a reaching rests on (shape and first test by the fix seat): it names a reflection only when that is the
 * proof, past the launch end and inside the allowance; else the last light the trace shows. Never "inside the allowance" for a shortfall
 * larger than it. The confidence stays low either way. Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { askFindingOf, templateAnswer } from '../src/agent/deterministic.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { compactFinding } from '../src/tools/compact.js';
import { describeEvent, findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { reachRestsOn, reachesPastBackscatter, shortfallData, shortWithinRecords } from '../src/trace/continuity.js';
import { testConfig, testCtx } from './service-doubles.js';

const ctx = testCtx({}, defaultDeps(testConfig({})));
const L = 1601, CONNECTOR = 596;

interface Shape { nm: 850 | 1300; pulseNs: number; refl: number; tailDbKm: number; tailM: number; connector: number; seed: number }
/** Fiber to 1,601 m past a connector at 596 m, a weak reflection there, a receiver that recovers from 2 dB over the fiber's level. The end marker is at markerM. */
function shot(o: Shape, markerM: number): Uint8Array {
  let s = o.seed * 7919 + 31;
  const u = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 9; i++) u();
  const g = () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
  const dx = o.pulseNs / 100, W = 0.1021 * o.pulseNs, slope = o.nm === 850 ? 2.5 : 0.7, bc = o.nm === 850 ? -68 : -76;
  const top = (r: number) => 5 * Math.log10(1 + 10 ** ((r - bc - 10 * Math.log10(o.pulseNs)) / 10));
  const fiber = (x: number) => -20 - (slope * x) / 1000 - (x > CONNECTOR ? 0.3 : 0);
  const end = fiber(L), floor = end + 2 - (o.tailDbKm * o.tailM) / 1000 - 1;
  const y = Array.from({ length: Math.round((L + o.tailM + 1500) / dx) }, (_, i) => {
    const x = i * dx, v = x - L - W;
    const level = x < 4 * dx ? -8 : x < L ? fiber(x) + (x >= CONNECTOR && x < CONNECTOR + W ? top(o.connector) : 0) : v < 0 ? end + top(o.refl)
      : x - L > o.tailM ? -90 : Math.max(end + top(o.refl) - (120 * v) / 1000, end + 2 - (o.tailDbKm * v) / 1000);
    return 5 * Math.log10(Math.max(10 ** (level / 5) + 10 ** (floor / 5) * 0.5 * g(), 10 ** ((floor - 6) / 5)));
  });
  return writeSor({
    wavelengthNm: o.nm, pulseNs: o.pulseNs, groupIndex: 1.482, backscatterCoefDb: bc, spacingM: dx, samplesDb: y, averagingTimeS: 30,
    events: [
      { distanceM: CONNECTOR, spliceLossDb: 0.3, reflectanceDb: o.connector, slopeDbPerKm: slope, isEnd: false, kind: 'reflective' },
      { distanceM: markerM, spliceLossDb: 0, reflectanceDb: o.refl, slopeDbPerKm: slope, isEnd: true, kind: 'reflective' },
    ],
  });
}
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
