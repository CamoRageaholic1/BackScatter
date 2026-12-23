/**
 * An open fiber end is never graded as a bad connector (2.4.1). After a strong end reflection a real receiver recovers slowly:
 * the trace goes on for hundreds of meters, smooth and quiet, falling faster than fiber can. It was read as light past the end,
 * and a healthy fiber failed on its own open end. Shapes measured on the example files of four instruments, and slower ones.
 * Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gradeTrace } from '../src/tools/workbench.js';
import { analyzeBytes } from '../src/tools/service.js';
import { defaultDeps } from '../src/tools/deps.js';
import { writeSor } from '../src/sor/write.js';
import { testConfig, testCtx } from './service-doubles.js';

const ctx = testCtx({}, defaultDeps(testConfig({})));

interface Tail { nm: number; pulseNs: number; dx: number; len: number; rec: number; refl: number; sn: number; drop: number; dbKm: number; clip: boolean; seed: number }
/** Fiber to `len` (m), an open end, then the receiver from `drop` dB under the fiber falling dbKm to a floor `sn` dB under it. */
async function shot(t: Tail): Promise<string> {
  let s = t.seed;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const slope = t.nm < 1000 ? 2.5 : 0.2, W = 0.1021 * t.pulseNs, end = -20 - (slope * t.len) / 1000, floor = 10 ** ((end - t.sn) / 5);
  const top = (t.refl + (t.nm < 1000 ? 66 : 81.9) - 10 * Math.log10(t.pulseNs)) / 2;
  const y = Array.from({ length: Math.round(t.rec / t.dx) }, (_, i) => {
    const x = i * t.dx, u = x - t.len;
    if (x < 5 * t.dx) return -10;
    const level = u < 0 ? -20 - (slope * x) / 1000 : u < W ? end + top : Math.max(end + top - (30 * (u - W)) / W, end - t.drop - (t.dbKm * u) / 1000);
    const p = 10 ** (level / 5) + (floor / 3) * g();
    return 5 * Math.log10(t.clip ? Math.max(p, floor / 10) : Math.abs(p) + floor / 1e3);
  });
  const events = [{ distanceM: t.len, spliceLossDb: 0, reflectanceDb: t.refl, slopeDbPerKm: slope, isEnd: true, kind: 'reflective' as const }];
  return (await analyzeBytes(ctx, writeSor({ wavelengthNm: t.nm, pulseNs: t.pulseNs, groupIndex: 1.4682, backscatterCoefDb: t.nm < 1000 ? -66 : -81.9, spacingM: t.dx, samplesDb: y, events, averagingTimeS: 30 }), 't.sor')).stored.id;
}

describe('a healthy fiber never fails on its open end, however slowly the receiver recovers', () => {
  for (const [nm, pulseNs, dx, len, rec] of [[1550, 30, 0.5, 1500, 3300], [1550, 100, 0.5, 4000, 8800], [1310, 10, 0.25, 600, 1300], [850, 50, 0.5, 950, 2500]] as const) {
    for (const dbKm of nm < 1000 ? [6, 7.5, 20] : [3, 8, 20, 60]) {
      // (known open, the same before this rule: the end is placed inside the recovery, and its slope fails the span attenuation)
      const todo = nm === 850 && dbKm === 6 ? 'the end is placed in the receiver recovery (FL2 in the 2.4.1 review)' : false;
      it(`${nm} nm, ${pulseNs} ns, a recovery of ${dbKm} dB/km`, { todo }, async () => {
        for (const refl of [-14.7, -30]) for (const sn of [6, 10, 14]) for (const clip of [false, true]) for (const seed of [1, 2, 3]) {
          const id = await shot({ nm, pulseNs, dx, len, rec, refl, sn, drop: 2, dbKm, clip, seed });
          for (const a of [{}, { expected_length_m: len }]) {
            const { grade } = await gradeTrace(ctx, id, a);
            assert.ok(grade.pass || grade.notGraded, `${refl} dB, ${sn} dB over the floor, ${clip ? 'clipped' : 'plain'} noise, seed ${seed}: ${grade.reasons[0]}`);
          }
        }
      });
    }
  }
});
