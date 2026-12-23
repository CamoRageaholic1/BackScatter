/**
 * The moving window (src/trace/sliding-window.ts) gives the very samples a sort of each window gives, and the most smoothing()
 * can be is a bound: the analysis leaves work out on the strength of both.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { smoothing, SMOOTHING_MOST } from '../src/trace/last-fall.js';
import { slidingWindow } from '../src/trace/sliding-window.js';

const rng = (seed: number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) | 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };

describe('a window that moves over a trace', () => {
  it('up, down, by jumps, over equal samples and changing width: every k-th sample and distance as sorted', () => {
    const r = rng(9), int = (n: number) => Math.floor(r() * n);
    for (let t = 0; t < 90; t++) {
      const n = 60 + int(2000), grid = [0, 0.001, 1][t % 3], y = Float32Array.from({ length: n }, () => { const v = r() * 20 - 40; return grid ? Math.round(v / grid) * grid : v; });
      const w = 4 + int(Math.min(n - 5, 500)), win = slidingWindow(y);
      let a = int(n - w), way = r() < 0.5 ? 1 : -1;
      for (let i = 0; i < 300; i++) {
        if (r() < 0.02) a = int(n - w);
        if (r() < 0.02) way = -way;
        a = Math.max(0, Math.min(n - w, a + way * (r() < 0.8 ? 1 : int(9))));
        const b = r() < 0.95 ? a + w : Math.min(n, a + w + 3), v = Float64Array.from(y.subarray(a, b)).sort(), h = (b - a) >> 1, k = int(b - a), d = v.map((x) => Math.abs(x - v[h])).sort();
        assert.equal(win.kth(a, b, h), v[h]);
        assert.equal(win.kth(a, b, k), v[k]);
        assert.equal(win.kthDistance(a, b, h, v[h]), d[h]);
        assert.equal(win.kthDistance(a, b, k, v[h]), d[k]);
      }
    }
  });
  it('a sample that is no number: as sorted, too', () => {
    const y = Float32Array.from({ length: 400 }, (_, i) => (i === 200 ? NaN : Math.sin(i))), win = slidingWindow(y);
    for (let a = 100; a < 300; a++) assert.deepEqual(win.kth(a, a + 50, 25), Float64Array.from(y.subarray(a, a + 50)).sort()[25]);
  });
});

it('smoothing() is never under 1 nor over SMOOTHING_MOST, however alike neighbouring samples are', () => {
  const r = rng(3);
  for (const make of [() => r(), (i: number) => i * i, (i: number) => Math.sin(i / 900), (i: number) => (i < 1500 ? 0 : 1), (i: number) => (i % 2 ? 1 : -1)]) for (const n of [8, 40, 300, 3000]) {
    const s = { trace: Float32Array.from({ length: n }, (_, i) => make(i)), n, dx: 1, x0M: 0, pulseWidthM: 10, maxDbKm: 1.5, nominalDbKm: 0.19 };
    const k = smoothing(s, 0, n, 0);
    assert.ok(k >= 1 && k <= SMOOTHING_MOST, `${n}: ${k}`);
  }
});

it('smoothing() stopped early: what it says the answer can still be always holds the answer', () => {
  const r = rng(5);
  let told = 0;
  for (const make of [() => r(), (i: number) => Math.sin(i / 40) + r(), (i: number) => Math.sin(i / 900), (i: number) => (i < 700 ? 0 : 1) + r() / 9]) for (const n of [8, 40, 300, 1500]) {
    const s = { trace: Float32Array.from({ length: n }, (_, i) => make(i)), n, dx: 1, x0M: 0, pulseWidthM: 10, maxDbKm: 1.5, nominalDbKm: 0.19 };
    const whole = smoothing(s, 0, n, 0);
    const same = smoothing(s, 0, n, 0, (least, most) => { told++; assert.ok(least <= whole && whole <= most, `${n}: ${least} ${whole} ${most}`); return false; });
    assert.equal(same, whole);
    // (stopped at once, it returns the least it was told)
    assert.equal(smoothing(s, 0, n, 0, () => true), 1);
  }
  assert.ok(told > 100);
});
