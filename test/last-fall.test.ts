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

/**
 * A 20 us shot through a receiver: a connector close before a reflective break, the pulse and the receiver each a pulse long,
 * then a receiver that comes down with a time constant of tauW pulse widths. The slower it is, the later the trace is half
 * way down after the break.
 */
function shot(o: { tauW: number; longer: number; dW: number; lossDb: number; connDb: number; endDb: number; breakM: number; seed: number }): { y: number[]; dx: number; W: number } {
  const dx = 16, W = 2042, p = Math.round((W * o.longer) / dx), n = Math.round((o.breakM * 1.3 + 12 * W) / dx), g = noise(o.seed);
  const pow = (dB: number) => 10 ** (dB / 5), iB = Math.round(o.breakM / dx), iC = Math.round((o.breakM - o.dW * W) / dx);
  let v = new Float64Array(n);
  for (let i = 0; i < iB; i++) v[i] = pow(-0.0002 * i * dx - (i >= iC ? o.lossDb : 0));
  v[iC] += p * pow(o.connDb - 0.0002 * iC * dx);
  v[iB] += p * pow(o.endDb - 0.0002 * o.breakM - o.lossDb);
  for (let pass = 0; pass < 2; pass++) {
    const out = new Float64Array(n);
    for (let i = 0, sum = 0; i < n; i++) { sum += v[i] - (i >= p ? v[i - p] : 0); out[i] = Math.max(0, sum) / p; }
    v = out;
  }
  const keep = Math.exp(-1 / ((o.tauW * W) / dx));
  for (let i = 1; i < n; i++) v[i] = keep * v[i - 1] + (1 - keep) * v[i];
  const floor = pow(-0.0002 * o.breakM - o.lossDb - 25);
  return { dx, W, y: Array.from(v, (q) => 5 * Math.log10(Math.max(floor * 0.05, q + floor * (1 + 0.3 * g())))) };
}

describe('the light is not claimed past a break seen through a slow receiver', () => {
  // (as analyze.ts reads it: the last fall, less what a pulse longer than declared can add)
  const at = (s: { y: number[]; dx: number; W: number }) => {
    const late = { byM: 0 }, x = lastLightM({ trace: s.y, n: s.y.length, dx: s.dx, x0M: 0, pulseWidthM: s.W, maxDbKm: 0.5, nominalDbKm: 0.2 }, s.y.length, late);
    return x === null ? null : x - late.byM;
  };
  for (const tauW of [0.1, 0.2, 0.3]) for (const longer of [1, 1.2]) {
    it(`time constant ${tauW} pulse widths, the pulse ${longer} times the declared one`, () => {
      let read = 0;
      for (const [lossDb, connDb, endDb] of [[0.5, 14, 17], [4, 1, 17], [4, 1, 13]]) for (const dW of [0.8, 1.3, 2.5, 3.6, 5.2]) for (const breakM of [48000, 50500]) {
        const s = shot({ tauW, longer, dW, lossDb, connDb, endDb, breakM, seed: 7 }), x = at(s);
        if (x === null) continue;
        read++;
        assert.ok(x <= breakM + s.dx, `connector ${lossDb} dB ${dW} W before the break at ${breakM} m: light claimed ${Math.round(x - breakM)} m past it`);
        assert.ok(x > breakM - 12 * s.W, `light to ${Math.round(x)} m only`);
      }
      // (at 0.3 no fall is read here, which claims no light either)
      if (tauW < 0.3) assert.ok(read > 5, `only ${read} shots show their last fall`);
    });
  }
});
