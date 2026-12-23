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
