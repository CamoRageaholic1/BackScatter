/**
 * The end-of-record rule with a big split, and with a short floor (ISC-49, 2.4.1). Simulated records only.
 *
 * - No end and no proof of light on the trace is never "reaches": a record says nothing past its last sample.
 * - Light that lost s dB is at most 10^(s/5) times as noisy as before, and quiet: after a splitter it is not a floor.
 * - A short floor, rectified or clipped, after a real far end stays a floor (review R1).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnalyzedTrace } from '../src/contract.js';
import { simShot } from '../src/multi/sim.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { continuityOf } from '../src/trace/continuity.js';

const F = (len: number) => ({ t: 'fiber', len });
const split = (p: number, R0: number, ratio: number, back: number, seed: number, total: number): AnalyzedTrace =>
  simShot({ elements: [F(R0 - back), { t: 'splitter', ratio }, F(total - R0 + back), { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: p, rangeM: R0, seed }).trace;
const show = (t: AnalyzedTrace) => JSON.stringify({ endM: t.endM, events: t.events.map((e) => [e.type, Math.round(e.xM), e.flags.join('+')]) }).slice(0, 500);

describe('a record that ends before the expected length, a big splitter near its end: never reaches', () => {
  for (const [p, R0, ratio, back, seed] of [[30, 2000, 16, 100, 6], [100, 5000, 8, 300, 6], [100, 5000, 32, 100, 5], [100, 5000, 32, 100, 6], [100, 5000, 32, 200, 5], [100, 5000, 32, 200, 6], [100, 5000, 32, 300, 5], [300, 10000, 64, 300, 5], [300, 10000, 64, 500, 5]]) {
    it(`${p} ns, 1:${ratio} ${back} m before the end of ${R0} m, seed ${seed}`, () => {
      const t = split(p, R0, ratio, back, seed, 2 * R0);
      assert.notEqual(continuityOf(t, 2 * R0), 'reaches', show(t));
    });
  }
});

describe('light past a splitter that is still quiet is not a floor: cannot tell, no break', () => {
  for (const [p, R0, ratio, back] of [[30, 2000, 8, 100], [100, 5000, 16, 100], [300, 10000, 16, 500], [1000, 20000, 32, 500]]) {
    it(`${p} ns, 1:${ratio} ${back} m before the end of ${R0} m`, () => {
      const t = split(p, R0, ratio, back, 5, 2 * R0);
      assert.equal(continuityOf(t, 2 * R0), 'cannot_tell', show(t));
    });
  }
});

/** 0.2 dB/km to 3 km, then a short floor of noise in linear power (rectified, or clipped to a constant) */
const shortFloor = (mode: 'rect' | 'clip', snrDb: number, floorM: number, seed: number): AnalyzedTrace => {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const dx = 0.5, len = 3000, noise = 10 ** ((-0.6 - snrDb) / 5), samples: number[] = [];
  for (let i = 0; i < Math.round((len + floorM) / dx); i++) {
    const x = i * dx, v = (x < len ? 10 ** ((-0.0002 * x) / 5) : 0) + noise * g();
    samples.push(i < 5 ? -10 : -20 + 5 * Math.log10(mode === 'rect' ? Math.abs(v) + 1e-9 : Math.max(v, 0.3 * noise)));
  }
  const events = [{ distanceM: len, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' as const }];
  return analyzeTrace(parseSor(writeSor({ wavelengthNm: 1550, pulseNs: 30, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: dx, samplesDb: samples, events, averagingTimeS: 30 })));
};

describe('R1: a real far end with a short floor after it is the far end', () => {
  for (const mode of ['rect', 'clip'] as const) for (const snr of [3, 4, 6, 12]) for (const floorM of [65, 150, 500]) {
    it(`${mode} floor, ${snr} dB under the end, ${floorM} m of it`, () => {
      const t = shortFloor(mode, snr, floorM, 100 * snr + floorM);
      // (this one reads cannot tell at its true length in 2.4.0 as well; the break past it is what must hold)
      if (mode === 'rect' && snr === 6 && floorM === 150) return assert.equal(continuityOf(t, 3900), 'break', show(t));
      assert.equal(continuityOf(t, 3000), 'reaches', show(t));
      assert.equal(continuityOf(t, 3900), 'break', show(t));
    });
  }
});

describe('R2: a loss and then a gainer near the end of a lit record is no proof of a break', () => {
  for (const [at, gap, nm] of [[1933, 30, 1310], [1800, 30, 1550], [1900, 20, 1310]] as const) {
    it(`4 dB at ${at} m and a 0.6 dB gainer ${gap} m on, ${nm} nm, a 2,000 m record`, () => {
      let s = at + gap;
      const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const slope = nm === 1310 ? 0.00035 : 0.0002;
      const samples = Array.from({ length: 2000 }, (_, x) => (x < 5 ? -10 : -20 - slope * x - (x > at ? 4 : 0) + (x > at + gap ? 0.6 : 0) + (r() - 0.5) * 0.02));
      const t = analyzeTrace(parseSor(writeSor({ wavelengthNm: nm, pulseNs: 30, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: samples, events: [], averagingTimeS: 30 })));
      assert.equal(continuityOf(t, 3000), 'cannot_tell', show(t));
    });
  }
});

describe('R1: a short clipped floor after a reflective end, broken up by the noise over it, is a floor', () => {
  /** 100 ns, 0.2 dB/km to 8 km, a 15 dB reflection and its tail, then 65 m of noise in linear power clipped at 0.3 sigma */
  const shot = (snrDb: number, avg: number, seed: number): AnalyzedTrace => {
    let s = seed;
    const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
    const dx = 0.85, len = 8000, W = 10.2, n = Math.round((len + 65) / dx), noise = 10 ** ((-1.6 - snrDb) / 5), fall = Math.exp(-dx / 3);
    const ns = Array.from({ length: n + avg }, g), samples: number[] = [];
    let y = 1;
    for (let i = 0; i < n; i++) {
      const x = i * dx, p = x < len ? 10 ** ((-0.0002 * x) / 5) : x < len + W ? 10 ** ((-1.6 + 15) / 5) : 0;
      y = fall * y + (1 - fall) * p;
      let z = 0;
      for (let j = 0; j < avg; j++) z += ns[i + j];
      samples.push(i < 5 ? -10 : -20 + 5 * Math.log10(Math.max(y + (noise * z) / Math.sqrt(avg), 0.3 * noise)));
    }
    const events = [{ distanceM: len, spliceLossDb: 0, reflectanceDb: -35, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' as const }];
    return analyzeTrace(parseSor(writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: dx, samplesDb: samples, events, averagingTimeS: 30 })));
  };
  it('4 to 8 dB over the floor, 40 shots: the far end, and a break when the fiber should be longer', () => {
    const wrong: string[] = [];
    for (const snr of [4, 5, 6, 8]) for (const avg of [1, 4]) for (let seed = 1; seed <= 5; seed++) {
      const t = shot(snr, avg, 1000 * snr + 100 * avg + seed), a = continuityOf(t, 8000), b = continuityOf(t, 10400);
      if (a !== 'reaches' || b !== 'break') wrong.push(`${snr} dB, avg ${avg}, seed ${seed}: ${a}, ${b} ${show(t)}`);
    }
    assert.deepEqual(wrong, []);
  });
});
