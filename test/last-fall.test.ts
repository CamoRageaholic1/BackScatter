/**
 * The last fall as proof of light (src/trace/last-fall.ts). Light falls as fiber does; a noise floor that steps down, or has
 * a bump on it, does not, and is no proof however clear the step (review of 434ee76, F1: 587 broken shots read reaches, 44 of
 * them PASS). And the light is never claimed past the break: a weak reflection there holds the trace up for a while.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lastLightM } from '../src/trace/last-fall.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { continuityOf } from '../src/trace/continuity.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';

function noise(seed: number): () => number {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  return () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}
const DX = 1, W = 10.21, LEN = 8000, REC = 10800;
/** 100 ns, 0.2 dB/km to lightTo, then what the floor function gives (dB under the light at the break), noise sd in dB. */
function samples(lightTo: number, floor: (x: number) => number, sd: number, seed: number): number[] {
  const g = noise(seed);
  return Array.from({ length: REC / DX }, (_, i) => {
    const x = i * DX;
    if (i < 5) return -10;
    return x < lightTo ? -20 - 0.0002 * x + Math.min(sd, 0.03) * g() : -20 - 0.0002 * lightTo - floor(x) + sd * g();
  });
}
const light = (y: number[]) => lastLightM({ trace: y, n: y.length, dx: DX, x0M: 0, pulseWidthM: W, maxDbKm: 1.5, nominalDbKm: 0.2 }, y.length);
const continuity = (y: number[]) => continuityOf(analyzeTrace(parseSor(writeSor({
  wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: DX, samplesDb: y, averagingTimeS: 30, events: [],
}))), LEN);

describe('a floor that changes level is no light', () => {
  const BREAKS = [4800, 6800];
  for (const breakM of BREAKS) for (const sd of [0.05, 0.3, 1]) {
    it(`broken at ${breakM} m of ${LEN}, the floor 3 dB lower from the expected end on, noise ${sd} dB`, () => {
      for (const seed of [1, 2, 3]) {
        const y = samples(breakM, (x) => (x < LEN ? 6 : 9), sd, seed), at = light(y);
        assert.ok(at === null || at <= breakM + 2, `seed ${seed}: light claimed to ${at} m`);
        assert.notEqual(continuity(y), 'reaches', `seed ${seed}`);
      }
    });
    it(`broken at ${breakM} m of ${LEN}, a 6 dB bump on the floor before the expected end, noise ${sd} dB`, () => {
      for (const seed of [1, 2, 3]) {
        const at = light(samples(breakM, (x) => (x > LEN - 20 * W && x < LEN ? 6 : 12), sd, seed));
        assert.ok(at === null || at <= breakM + 2, `seed ${seed}: light claimed to ${at} m`);
      }
    });
  }
  it('a healthy fiber of the same length keeps its proof', () => {
    for (const sd of [0.05, 0.3, 1]) for (const seed of [1, 2, 3]) {
      const at = light(samples(LEN, () => 9, sd, seed));
      assert.ok(at !== null && at <= LEN + 2 && at > LEN - 5 * W, `noise ${sd}, seed ${seed}: ${at}`);
    }
  });
});

describe('the light is not claimed past a break', () => {
  for (const heldW of [1, 1.5, 2, 2.4]) {
    it(`a weak reflection holds the trace up for ${heldW} pulse widths after the break`, () => {
      for (const sd of [0.02, 0.1, 0.3]) for (const seed of [1, 2, 3]) {
        const at = light(samples(6000, (x) => (x < 6000 + heldW * W ? -0.6 : 9), sd, seed));
        assert.ok(at === null || at <= 6002, `noise ${sd}, seed ${seed}: light claimed to ${at} m`);
      }
    });
  }
});
