/** A shot whose reaching rests on the last light only (shape by the fix seat). Used by reach-rests-on.test.ts and last-light-words.test.ts. */
import { writeSor } from '../src/sor/write.js';

export const L = 1601, CONNECTOR = 596;

export interface Shape { nm: 850 | 1300; pulseNs: number; refl: number; tailDbKm: number; tailM: number; connector: number; seed: number; /** a splice at 1,100 m with this loss, dB */ step?: number }
/** Fiber to 1,601 m past a connector at 596 m, a weak reflection there, a receiver that recovers from 2 dB over the fiber's level. The end marker is at markerM. */
export function shot(o: Shape, markerM: number): Uint8Array {
  let s = o.seed * 7919 + 31;
  const u = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 9; i++) u();
  const g = () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
  const dx = o.pulseNs / 100, W = 0.1021 * o.pulseNs, slope = o.nm === 850 ? 2.5 : 0.7, bc = o.nm === 850 ? -68 : -76;
  const top = (r: number) => 5 * Math.log10(1 + 10 ** ((r - bc - 10 * Math.log10(o.pulseNs)) / 10));
  const fiber = (x: number) => -20 - (slope * x) / 1000 - (x > CONNECTOR ? 0.3 : 0) - (x > 1100 ? o.step ?? 0 : 0);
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
      ...(o.step ? [{ distanceM: 1100, spliceLossDb: o.step, reflectanceDb: null, slopeDbPerKm: slope, isEnd: false, kind: 'nonreflective' as const }] : []),
      { distanceM: markerM, spliceLossDb: 0, reflectanceDb: o.refl, slopeDbPerKm: slope, isEnd: true, kind: 'reflective' },
    ],
  });
}
