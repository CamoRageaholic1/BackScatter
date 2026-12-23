/**
 * Simulated shots for the no-end-found rule (test/no-end-reaches.test.ts), and the generator that makes them: the review
 * seat's (rv/lib.mts), pulse-averaged backscatter with noise of constant linear power, a one-pole receiver, the four ways a
 * unit shows its noise, and constant padding at the end of the file. No real files.
 */
import { writeSor } from '../src/sor/write.js';

export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface NoEndShot {
  pulseNs: number;
  dx: number;
  /** length of the record (m), padding not counted */
  recM: number;
  /** where the light ends (m) */
  len: number;
  /** the far end's or break's reflection (dB over the backscatter), or none */
  endRefl?: number | null;
  ev?: Array<{ x: number; loss: number; refl?: number }>;
  /** the events are in the file's event table */
  listed?: boolean;
  /** the OTDR's end marker (m), or none */
  markerM?: number;
  /** dB (one way) from the start of the fiber to the noise */
  snr0: number;
  seed: number;
  /** how the unit shows noise: rectified, clipped, smoothed, or uniform in dB */
  mode?: 'rect' | 'clip' | 'smooth' | 'uniform';
  avg?: number;
  pad?: number;
}

export function noEndShot(s: NoEndShot): Uint8Array {
  const r = rng(s.seed), g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const W = 0.1021 * s.pulseNs, n = Math.round(s.recM / s.dx), p = new Float64Array(n), np = 10 ** (-s.snr0 / 5);
  const ev = [...(s.ev ?? [])].sort((a, b) => a.x - b.x), mode = s.mode ?? 'rect', k = s.avg ?? 1;
  const lvl = (x: number) => ev.reduce((v, e) => (x > e.x ? v - e.loss : v), -0.0002 * x);
  const spikes = ev.filter((e) => e.refl).map((e) => [e.x, 10 ** ((lvl(e.x) + e.refl!) / 5)]);
  if (s.endRefl) spikes.push([s.len, 10 ** ((lvl(s.len) + s.endRefl) / 5)]);
  const kW = Math.max(1, Math.round(W / s.dx)), sum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + (i * s.dx < s.len ? 10 ** (lvl(i * s.dx) / 5) : 0);
  for (let i = 0; i < n; i++) p[i] = (sum[i + 1] - sum[Math.max(0, i + 1 - kW)]) / kW;
  for (const [x, a] of spikes) for (let i = Math.max(0, Math.ceil(x / s.dx)); i < n && i * s.dx < x + W; i++) p[i] += a;
  const a = Math.exp(-s.dx / 3);
  let y = p[0];
  for (let i = 0; i < n; i++) { y = a * y + (1 - a) * p[i]; p[i] = y; }
  const ns: number[] = [], out: number[] = [];
  for (let i = 0; i < n + k; i++) ns.push(g());
  for (let i = 0; i < n; i++) {
    let z = 0;
    for (let j = 0; j < k; j++) z += ns[i + j];
    z /= Math.sqrt(k);
    const v = p[i] + np * z;
    const d = mode === 'rect' ? 5 * Math.log10(Math.abs(v) + 1e-9)
      : mode === 'clip' ? 5 * Math.log10(v <= np * 0.3 ? np * 0.3 : v)
      : mode === 'smooth' ? 5 * Math.log10(Math.sqrt(p[i] ** 2 + np * np)) + z * 0.05 * Math.min(1, np / Math.max(p[i], 1e-12)) + z * 0.003
      : Math.max(5 * Math.log10(p[i] + 1e-12) + z * 0.006, -s.snr0 + z * 0.3);
    out.push(i < 5 ? 10 : d);
  }
  for (let i = 0; i < (s.pad ?? 0); i++) out.push(-s.snr0 - 8);
  return writeSor({
    wavelengthNm: 1550, pulseNs: s.pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: s.dx, averagingTimeS: 30,
    samplesDb: out.map((v) => -20 + Math.max(-45, v)),
    events: [
      ...(s.listed ? ev.map((e) => ({ distanceM: e.x, spliceLossDb: e.loss, reflectanceDb: e.refl ? -50 : null, slopeDbPerKm: 0.2, isEnd: false, kind: e.refl ? 'reflective' as const : 'nonreflective' as const })) : []),
      ...(s.markerM === undefined ? [] : [{ distanceM: s.markerM, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' as const }]),
    ],
  });
}

/**
 * Fibers broken inside the record that read reaches and graded PASS at the expected length up to 2.4.0: the analysis finds
 * no end on them (faint light, the floor 1.5 to 3 dB under it) and no proof of light either. exp is the expected length.
 */
export const BROKEN_PASSED: ReadonlyArray<{ exp: number; s: NoEndShot }> = [
  { exp: 20250, s: { pulseNs: 3000, dx: 2, recM: 24107, len: 8722, endRefl: 6, snr0: 3.34, seed: 16, mode: 'rect', avg: 1, pad: 40, listed: true, ev: [{ x: 4572, loss: 0.1, refl: 4 }] } },
  { exp: 3615, s: { pulseNs: 300, dx: 2, recM: 3971, len: 2535, endRefl: 15, snr0: 2.31, seed: 326, mode: 'clip', avg: 4, pad: 150, listed: true, ev: [{ x: 2207, loss: 0.3, refl: 12 }] } },
  { exp: 7169, s: { pulseNs: 1000, dx: 2, recM: 9458, len: 5598, endRefl: null, snr0: 2.72, seed: 455, mode: 'rect', avg: 1, pad: 0, listed: true, ev: [{ x: 3025, loss: 0.1 }] } },
  { exp: 5437, s: { pulseNs: 1000, dx: 0.5, recM: 5835, len: 2815, endRefl: 15, snr0: 2.36, seed: 467, mode: 'smooth', avg: 4, pad: 0, listed: true, ev: [{ x: 1991, loss: 0.3 }] } },
  { exp: 2489, s: { pulseNs: 100, dx: 2, recM: 4674, len: 1561, endRefl: 6, snr0: 3.41, seed: 667, mode: 'smooth', avg: 1, pad: 150, listed: true, ev: [{ x: 680, loss: 0.1 }] } },
  { exp: 14310, s: { pulseNs: 3000, dx: 0.5, recM: 28866, len: 7449, endRefl: null, snr0: 3.59, seed: 755, mode: 'rect', avg: 1, pad: 150, listed: true, ev: [{ x: 3042, loss: 0.6, refl: 4 }] } },
  { exp: 8392, s: { pulseNs: 1000, dx: 0.5, recM: 12489, len: 7516, endRefl: null, snr0: 3.1, seed: 770, mode: 'smooth', avg: 4, pad: 0, listed: true, ev: [{ x: 3496, loss: 0.1 }] } },
  { exp: 1980, s: { pulseNs: 100, dx: 2, recM: 3081, len: 1718, endRefl: null, snr0: 3.44, seed: 780, mode: 'uniform', avg: 1, pad: 150, listed: true, ev: [{ x: 1074, loss: 0.1 }] } },
  { exp: 1288, s: { pulseNs: 10, dx: 0.25, recM: 3219, len: 734, endRefl: 6, snr0: 1.75, seed: 1085, mode: 'uniform', avg: 1, pad: 150, listed: true, ev: [{ x: 487, loss: 0.1 }] } },
  { exp: 512, s: { pulseNs: 30, dx: 0.5, recM: 806, len: 206, endRefl: null, snr0: 2.14, seed: 1128, mode: 'uniform', avg: 4, pad: 40, listed: true, ev: [{ x: 81, loss: 0.6, refl: 12 }] } },
  { exp: 6972, s: { pulseNs: 1000, dx: 1, recM: 8647, len: 5516, endRefl: null, snr0: 2.9, seed: 1348, mode: 'smooth', avg: 4, pad: 0, listed: true, ev: [{ x: 4737, loss: 0.3, refl: 12 }] } },
  { exp: 1544, s: { pulseNs: 10, dx: 0.5, recM: 2298, len: 1198, endRefl: null, snr0: 2.34, seed: 1502, mode: 'smooth', avg: 1, pad: 0, listed: true, ev: [{ x: 905, loss: 0.6 }] } },
  { exp: 1344, s: { pulseNs: 10, dx: 0.25, recM: 1620, len: 1161, endRefl: null, snr0: 2.33, seed: 1973, mode: 'uniform', avg: 4, pad: 0, listed: true, ev: [{ x: 361, loss: 0.6 }] } },
  { exp: 12073, s: { pulseNs: 3000, dx: 1, recM: 23533, len: 6126, endRefl: null, snr0: 2.83, seed: 2131, mode: 'clip', avg: 1, pad: 150, listed: true, ev: [{ x: 3912, loss: 0.1, refl: 6 }] } },
  { exp: 1938, s: { pulseNs: 300, dx: 1, recM: 3087, len: 1039, endRefl: null, snr0: 3.51, seed: 2891, mode: 'rect', avg: 4, pad: 40, listed: true, ev: [{ x: 450, loss: 0.3 }] } },
  { exp: 760, s: { pulseNs: 10, dx: 0.5, recM: 1637, len: 633, endRefl: 15, snr0: 1.73, seed: 3058, mode: 'uniform', avg: 1, pad: 0, listed: true, ev: [{ x: 259, loss: 0.1 }] } },
  { exp: 8472, s: { pulseNs: 1000, dx: 0.5, recM: 13125, len: 5013, endRefl: null, snr0: 2.8, seed: 3219, mode: 'rect', avg: 1, pad: 40, listed: true, ev: [{ x: 2865, loss: 0.3, refl: 12 }] } },
  { exp: 1941, s: { pulseNs: 100, dx: 1, recM: 2256, len: 1119, endRefl: 15, snr0: 3.32, seed: 3344, mode: 'smooth', avg: 1, pad: 0, listed: true, ev: [{ x: 586, loss: 0.1 }] } },
  { exp: 3430, s: { pulseNs: 100, dx: 0.5, recM: 3932, len: 1929, endRefl: 15, snr0: 3.49, seed: 3421, mode: 'rect', avg: 1, pad: 40, listed: true, ev: [{ x: 1494, loss: 0.1 }] } },
  { exp: 879, s: { pulseNs: 10, dx: 0.5, recM: 1016, len: 569, endRefl: null, snr0: 1.71, seed: 3544, mode: 'clip', avg: 1, pad: 150, listed: true, ev: [{ x: 478, loss: 0.1 }] } },
  { exp: 9306, s: { pulseNs: 3000, dx: 0.5, recM: 11343, len: 6126, endRefl: 6, snr0: 3.33, seed: 3736, mode: 'smooth', avg: 4, pad: 150, listed: true, ev: [{ x: 4218, loss: 0.6, refl: 6 }] } },
  { exp: 12868, s: { pulseNs: 3000, dx: 0.5, recM: 19732, len: 6126, endRefl: 6, snr0: 2.83, seed: 3808, mode: 'uniform', avg: 1, pad: 40, listed: true, ev: [{ x: 4410, loss: 0.1 }] } },
  { exp: 1077, s: { pulseNs: 10, dx: 0.5, recM: 1656, len: 621, endRefl: 15, snr0: 2.22, seed: 3902, mode: 'uniform', avg: 1, pad: 40, listed: true, ev: [{ x: 191, loss: 0.6 }] } },
  { exp: 2209, s: { pulseNs: 30, dx: 0.25, recM: 3723, len: 1696, endRefl: 15, snr0: 1.94, seed: 4255, mode: 'smooth', avg: 4, pad: 0, listed: true, ev: [{ x: 1388, loss: 0.1 }] } },
  { exp: 6140, s: { pulseNs: 1000, dx: 2, recM: 8101, len: 3494, endRefl: null, snr0: 2.8, seed: 4306, mode: 'smooth', avg: 1, pad: 150, listed: true, ev: [{ x: 2339, loss: 0.6, refl: 12 }] } },
  { exp: 9785, s: { pulseNs: 3000, dx: 1, recM: 15739, len: 7178, endRefl: null, snr0: 3.04, seed: 4331, mode: 'smooth', avg: 4, pad: 40, listed: true, ev: [{ x: 3369, loss: 0.1, refl: 4 }] } },
  { exp: 3398, s: { pulseNs: 10, dx: 0.5, recM: 3692, len: 2469, endRefl: null, snr0: 2.09, seed: 4339, mode: 'uniform', avg: 1, pad: 150, listed: true, ev: [{ x: 866, loss: 0.1 }] } },
  { exp: 1893, s: { pulseNs: 300, dx: 2, recM: 4251, len: 1163, endRefl: 6, snr0: 2.03, seed: 4364, mode: 'smooth', avg: 4, pad: 40, listed: true, ev: [{ x: 764, loss: 0.3 }] } },
  { exp: 2197, s: { pulseNs: 100, dx: 0.5, recM: 3797, len: 1895, endRefl: null, snr0: 2.18, seed: 4511, mode: 'clip', avg: 4, pad: 150, listed: true, ev: [{ x: 1422, loss: 0.3 }] } },
  { exp: 15008, s: { pulseNs: 3000, dx: 0.25, recM: 35602, len: 6333, endRefl: null, snr0: 3.07, seed: 4531, mode: 'uniform', avg: 1, pad: 40, listed: true, ev: [{ x: 2535, loss: 0.3, refl: 6 }] } },
  { exp: 1249, s: { pulseNs: 30, dx: 0.5, recM: 2041, len: 545, endRefl: 15, snr0: 1.71, seed: 5302, mode: 'rect', avg: 4, pad: 0, listed: true, ev: [{ x: 457, loss: 0.1 }] } },
  { exp: 6885, s: { pulseNs: 1000, dx: 0.5, recM: 12304, len: 5467, endRefl: 15, snr0: 3.19, seed: 5311, mode: 'smooth', avg: 4, pad: 40, listed: true, ev: [{ x: 1799, loss: 0.6 }] } },
  { exp: 2513, s: { pulseNs: 10, dx: 0.5, recM: 4031, len: 2207, endRefl: null, snr0: 2.24, seed: 5377, mode: 'clip', avg: 1, pad: 40, listed: true, ev: [{ x: 1815, loss: 0.3 }] } },
  { exp: 1016, s: { pulseNs: 10, dx: 0.5, recM: 2065, len: 520, endRefl: 15, snr0: 1.7, seed: 5622, mode: 'smooth', avg: 1, pad: 150, listed: true, ev: [{ x: 288, loss: 0.1 }] } },
  { exp: 1919, s: { pulseNs: 100, dx: 1, recM: 4138, len: 1415, endRefl: null, snr0: 1.88, seed: 5661, mode: 'uniform', avg: 1, pad: 0, listed: true, ev: [{ x: 917, loss: 0.1 }] } },
  { exp: 3246, s: { pulseNs: 300, dx: 1, recM: 3610, len: 2391, endRefl: null, snr0: 2.08, seed: 5664, mode: 'rect', avg: 1, pad: 0, listed: true, ev: [{ x: 1560, loss: 0.1 }] } },
  { exp: 6698, s: { pulseNs: 1000, dx: 2, recM: 11847, len: 5310, endRefl: null, snr0: 3.16, seed: 5689, mode: 'smooth', avg: 4, pad: 0, listed: true, ev: [{ x: 4388, loss: 0.6, refl: 12 }] } },
  { exp: 2123, s: { pulseNs: 30, dx: 0.25, recM: 4644, len: 1545, endRefl: null, snr0: 2.41, seed: 5965, mode: 'rect', avg: 4, pad: 40, listed: true, ev: [{ x: 1066, loss: 0.6 }] } },
  { exp: 4242, s: { pulseNs: 1000, dx: 1, recM: 5001, len: 2042, endRefl: null, snr0: 2.01, seed: 6006, mode: 'clip', avg: 4, pad: 150, listed: true, ev: [{ x: 770, loss: 0.1 }] } },
  { exp: 2306, s: { pulseNs: 100, dx: 0.25, recM: 3632, len: 1484, endRefl: 15, snr0: 1.9, seed: 6045, mode: 'clip', avg: 1, pad: 40, listed: true, ev: [{ x: 628, loss: 0.1 }] } },
  { exp: 552, s: { pulseNs: 10, dx: 0.5, recM: 1196, len: 441, endRefl: 6, snr0: 1.89, seed: 6057, mode: 'uniform', avg: 4, pad: 150, listed: true, ev: [{ x: 354, loss: 0.3 }] } },
  { exp: 1278, s: { pulseNs: 30, dx: 0.25, recM: 2326, len: 898, endRefl: 6, snr0: 1.98, seed: 6122, mode: 'uniform', avg: 1, pad: 0, listed: true, ev: [{ x: 589, loss: 0.3 }] } },
  { exp: 4218, s: { pulseNs: 1000, dx: 2, recM: 7248, len: 3515, endRefl: null, snr0: 2.3, seed: 6124, mode: 'clip', avg: 4, pad: 40, listed: true, ev: [{ x: 2298, loss: 0.1 }] } },
  { exp: 21227, s: { pulseNs: 3000, dx: 0.25, recM: 23049, len: 8991, endRefl: null, snr0: 3.6, seed: 6574, mode: 'uniform', avg: 4, pad: 150, listed: true, ev: [{ x: 7453, loss: 0.3, refl: 4 }] } },
  { exp: 2074, s: { pulseNs: 10, dx: 0.25, recM: 3260, len: 1788, endRefl: 15, snr0: 3.66, seed: 6640, mode: 'rect', avg: 1, pad: 40, listed: true, ev: [{ x: 591, loss: 0.3 }] } },
  { exp: 1652, s: { pulseNs: 300, dx: 0.25, recM: 3504, len: 1255, endRefl: 6, snr0: 1.85, seed: 6661, mode: 'smooth', avg: 1, pad: 150, listed: true, ev: [{ x: 685, loss: 0.1 }] } },
  { exp: 6345, s: { pulseNs: 1000, dx: 2, recM: 12616, len: 4896, endRefl: null, snr0: 3.08, seed: 6736, mode: 'rect', avg: 4, pad: 150, listed: true, ev: [{ x: 2720, loss: 0.6, refl: 4 }] } },
  { exp: 1204, s: { pulseNs: 30, dx: 1, recM: 2305, len: 753, endRefl: 15, snr0: 3.45, seed: 6785, mode: 'uniform', avg: 1, pad: 150, listed: true, ev: [{ x: 663, loss: 0.3 }] } },
  { exp: 1935, s: { pulseNs: 10, dx: 0.5, recM: 3738, len: 1215, endRefl: null, snr0: 1.84, seed: 6897, mode: 'uniform', avg: 4, pad: 40, listed: true, ev: [{ x: 556, loss: 0.1 }] } },
  { exp: 2539, s: { pulseNs: 300, dx: 0.5, recM: 2884, len: 1832, endRefl: 6, snr0: 2.17, seed: 7006, mode: 'rect', avg: 1, pad: 150, listed: true, ev: [{ x: 857, loss: 0.3 }] } },
  { exp: 1465, s: { pulseNs: 10, dx: 0.5, recM: 1578, len: 619, endRefl: null, snr0: 2.22, seed: 7311, mode: 'uniform', avg: 1, pad: 150, listed: true, ev: [{ x: 444, loss: 0.6 }] } },
  { exp: 3501, s: { pulseNs: 1000, dx: 0.25, recM: 5365, len: 2790, endRefl: null, snr0: 2.66, seed: 7812, mode: 'uniform', avg: 4, pad: 40, listed: true, ev: [{ x: 2158, loss: 0.6, refl: 12 }] } },
  { exp: 1365, s: { pulseNs: 100, dx: 0.5, recM: 1870, len: 712, endRefl: null, snr0: 3.24, seed: 7973, mode: 'rect', avg: 4, pad: 150, listed: true, ev: [{ x: 296, loss: 0.1 }] } },
  { exp: 1661, s: { pulseNs: 100, dx: 0.5, recM: 2005, len: 1092, endRefl: null, snr0: 2.02, seed: 8060, mode: 'rect', avg: 4, pad: 0, listed: true, ev: [{ x: 668, loss: 0.3 }] } },
  { exp: 3061, s: { pulseNs: 300, dx: 1, recM: 3480, len: 1834, endRefl: null, snr0: 2.17, seed: 8109, mode: 'rect', avg: 4, pad: 40, listed: true, ev: [{ x: 788, loss: 0.3 }] } },
  { exp: 1325, s: { pulseNs: 30, dx: 1, recM: 2815, len: 615, endRefl: 15, snr0: 1.72, seed: 8132, mode: 'uniform', avg: 1, pad: 40, listed: true, ev: [{ x: 536, loss: 0.1 }] } },
  { exp: 3008, s: { pulseNs: 1000, dx: 1, recM: 5918, len: 2128, endRefl: null, snr0: 2.23, seed: 8195, mode: 'smooth', avg: 1, pad: 40, listed: true, ev: [{ x: 1076, loss: 0.3 }] } },
  { exp: 10517, s: { pulseNs: 1000, dx: 1, recM: 12465, len: 9313, endRefl: 6, snr0: 3.46, seed: 8199, mode: 'smooth', avg: 1, pad: 150, listed: true, ev: [{ x: 5710, loss: 0.1 }] } },
  { exp: 10140, s: { pulseNs: 1000, dx: 0.25, recM: 13534, len: 4114, endRefl: 15, snr0: 2.92, seed: 8418, mode: 'uniform', avg: 1, pad: 150, listed: true, ev: [{ x: 2329, loss: 0.6, refl: 6 }] } },
  { exp: 1146, s: { pulseNs: 30, dx: 1, recM: 1838, len: 920, endRefl: 6, snr0: 2.28, seed: 8419, mode: 'uniform', avg: 4, pad: 0, listed: true, ev: [{ x: 280, loss: 0.6 }] } },
  { exp: 4009, s: { pulseNs: 100, dx: 1, recM: 4367, len: 2116, endRefl: 6, snr0: 2.02, seed: 8516, mode: 'rect', avg: 4, pad: 150, listed: true, ev: [{ x: 1096, loss: 0.1 }] } },
  { exp: 4004, s: { pulseNs: 1000, dx: 1, recM: 7367, len: 3423, endRefl: null, snr0: 2.28, seed: 8637, mode: 'rect', avg: 4, pad: 150, listed: true, ev: [{ x: 2436, loss: 0.1, refl: 12 }] } },
  { exp: 6252, s: { pulseNs: 1000, dx: 2, recM: 7199, len: 2910, endRefl: 15, snr0: 2.68, seed: 8824, mode: 'clip', avg: 4, pad: 150, listed: true, ev: [{ x: 2072, loss: 0.6 }] } },
  { exp: 11077, s: { pulseNs: 3000, dx: 2, recM: 11899, len: 6126, endRefl: 6, snr0: 3.33, seed: 8856, mode: 'rect', avg: 1, pad: 0, listed: true, ev: [{ x: 2702, loss: 0.6, refl: 6 }] } },
  { exp: 1585, s: { pulseNs: 10, dx: 0.25, recM: 2261, len: 686, endRefl: 15, snr0: 3.24, seed: 8984, mode: 'uniform', avg: 1, pad: 40, listed: true, ev: [{ x: 451, loss: 0.1 }] } },
];

/** Healthy fibers on which the analysis finds no end, with a fall the samples show at the far end: they reach and pass. */
export const REACHES: ReadonlyArray<{ exp: number; s: NoEndShot }> = [
  { exp: 2061, s: { pulseNs: 30, dx: 1, recM: 2143, len: 2061, endRefl: 20, snr0: 16.51, seed: 282, mode: 'rect', avg: 4, pad: 0, listed: true, ev: [{ x: 953, loss: 0.1 }] } },
  { exp: 2360, s: { pulseNs: 10, dx: 0.5, recM: 3066, len: 2360, endRefl: 20, snr0: 2.07, seed: 1171, mode: 'smooth', avg: 4, pad: 40, listed: true, ev: [{ x: 1054, loss: 0.1 }] } },
  { exp: 3344, s: { pulseNs: 10, dx: 0.5, recM: 3537, len: 3344, endRefl: 15, snr0: 3.77, seed: 1961, mode: 'uniform', avg: 1, pad: 0, listed: true, ev: [{ x: 2310, loss: 0.1 }] } },
  { exp: 2091, s: { pulseNs: 10, dx: 0.25, recM: 2207, len: 2091, endRefl: 15, snr0: 4.52, seed: 2256, mode: 'clip', avg: 4, pad: 40, listed: true, ev: [{ x: 656, loss: 0.1 }] } },
  { exp: 2599, s: { pulseNs: 100, dx: 0.25, recM: 2711, len: 2599, endRefl: 20, snr0: 3.82, seed: 2663, mode: 'rect', avg: 1, pad: 40, listed: true, ev: [{ x: 1749, loss: 0.3 }] } },
];

/**
 * Healthy fibers that passed in 2.4.0 with nothing on the trace to show it: the light fades into the noise, or too little
 * record is left past the far end to show a fall. A broken fiber gives the same picture: cannot tell, not graded.
 */
export const HEALTHY_NOT_SHOWN: ReadonlyArray<{ exp: number; s: NoEndShot }> = [
  { exp: 3117, s: { pulseNs: 1000, dx: 2, recM: 3236, len: 3117, endRefl: 6, snr0: 6.92, seed: 16, mode: 'smooth', avg: 4, pad: 150, listed: true, ev: [{ x: 2601, loss: 0.3 }] } },
  { exp: 4121, s: { pulseNs: 1000, dx: 0.25, recM: 4224, len: 4121, endRefl: 20, snr0: 7.12, seed: 713, mode: 'rect', avg: 1, pad: 40, listed: true, ev: [{ x: 1749, loss: 0.3 }] } },
  { exp: 1467, s: { pulseNs: 100, dx: 1, recM: 1514, len: 1467, endRefl: 6, snr0: 2.09, seed: 1338, mode: 'rect', avg: 4, pad: 150, listed: true, ev: [{ x: 890, loss: 0.3 }] } },
  { exp: 2934, s: { pulseNs: 100, dx: 2, recM: 3000, len: 2934, endRefl: 15, snr0: 2.69, seed: 1494, mode: 'uniform', avg: 1, pad: 0, listed: true, ev: [{ x: 957, loss: 0.6 }] } },
];
