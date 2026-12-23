/**
 * A place in the event table is no proof of light (2.4.1). A weak break with a slow receiver tail, and the OTDR's end marker
 * further on in that tail: the proof was cut back to the listed reflection at the marker, where the samples show none, and the
 * broken fiber read as reaching it. Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { continuityOf } from '../src/trace/continuity.js';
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

const SHAPES: Omit<Shape, 'seed'>[] = [
  { nm: 850, pulseNs: 100, refl: -50, tailDbKm: 10, tailM: 770, connector: -45 },
  { nm: 850, pulseNs: 300, refl: -45, tailDbKm: 10, tailM: 770, connector: -45 },
  { nm: 850, pulseNs: 300, refl: -45, tailDbKm: 14, tailM: 770, connector: -30 },
  { nm: 1300, pulseNs: 300, refl: -50, tailDbKm: 10, tailM: 770, connector: -45 },
];

describe('a listed reflection the samples do not show is no place the light reaches', () => {
  for (const o of SHAPES) {
    const name = `${o.nm} nm, ${o.pulseNs} ns, a ${o.refl} dB end, a tail of ${o.tailDbKm} dB/km`;
    it(`${name}: a break 78 m before the end marker never reaches it`, async () => {
      for (let seed = 1; seed <= 12; seed++) {
        const t = (await stored(shot({ ...o, seed }, L + 78))).trace;
        assert.notEqual(continuityOf(t, L + 78), 'reaches', `seed ${seed}: light to ${t.lightProvenAtM} / ${t.lastLightM}`);
      }
    });
    it(`${name}: the whole fiber still reaches its end`, async () => {
      for (let seed = 1; seed <= 12; seed++) assert.equal(continuityOf((await stored(shot({ ...o, seed }, L))).trace, L), 'reaches', `seed ${seed}`);
    });
  }
});
