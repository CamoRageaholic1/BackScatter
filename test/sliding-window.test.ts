/**
 * The moving window (src/trace/sliding-window.ts) gives the very samples a sort of each window gives.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
