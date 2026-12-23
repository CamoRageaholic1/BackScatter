/**
 * The end-of-record rule on the review's failures of 0354f74 (2.4.1). Simulated records only.
 *
 * - F1: a real break before a long flat floor stays a break, however smooth the floor.
 * - A short, quiet, flat floor can be faint light past a splitter: cannot tell, but the answer names the drop and asks for a
 *   longer range.
 * - F2: a steep drop in the last few samples of a lit record is not noise: cannot tell, never a break or reaches.
 * - A clipped floor too short to name its clip level, or held for fewer samples than a noise window, is a floor.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnalyzedTrace } from '../src/contract.js';
import { deterministicAsk } from '../src/agent/deterministic.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { continuityOf } from '../src/trace/continuity.js';
import { withUnits } from '../src/units.js';
import { testConfig, testCtx } from './service-doubles.js';

type Marks = NonNullable<Parameters<typeof writeSor>[0]['events']>;
const rng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const gauss = (r: () => number) => () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
const show = (t: AnalyzedTrace) => JSON.stringify({ endM: t.endM, events: t.events.map((e) => [e.type, Math.round(e.xM), e.flags.join('+')]) }).slice(0, 500);

interface Shot { pulseNs: number; nm: number; slope: number; dx: number; recM: number; len: number; endRefl: number | null; ev: Array<{ x: number; loss: number; refl?: number }>; snr0: number; tau: number; seed: number; mode: 'uniform' | 'rect'; avg: number; pad?: number; marks?: Marks }
/** the review seat's generator: backscatter over the pulse, a one-pole receiver, noise in linear power (rect) or on the display (uniform) */
function samples(s: Shot): number[] {
  const g = gauss(rng(s.seed)), W = 0.1021 * s.pulseNs, n = Math.round(s.recM / s.dx), p = new Float64Array(n), np = 10 ** (-s.snr0 / 5);
  const lvl = (x: number) => s.ev.reduce((v, e) => (x > e.x ? v - e.loss : v), -(s.slope / 1000) * x);
  const spikes = s.ev.filter((e) => e.refl).map((e) => [e.x, 10 ** ((lvl(e.x) + e.refl!) / 5)]);
  if (s.endRefl !== null) spikes.push([s.len, 10 ** ((lvl(s.len) + s.endRefl) / 5)]);
  const kW = Math.max(1, Math.round(W / s.dx)), sum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sum[i + 1] = sum[i] + (i * s.dx < s.len ? 10 ** (lvl(i * s.dx) / 5) : 0);
  for (let i = 0; i < n; i++) p[i] = (sum[i + 1] - sum[Math.max(0, i + 1 - kW)]) / kW;
  for (const [x, a] of spikes) for (let i = Math.max(0, Math.ceil(x / s.dx)); i < n && i * s.dx < x + W; i++) p[i] += a;
  const a = Math.exp(-s.dx / s.tau), ns = Array.from({ length: n + s.avg }, g), out: number[] = [];
  let y = p[0];
  for (let i = 0; i < n; i++) {
    y = a * y + (1 - a) * p[i];
    let z = 0;
    for (let j = 0; j < s.avg; j++) z += ns[i + j];
    z /= Math.sqrt(s.avg);
    const d = s.mode === 'rect' ? 5 * Math.log10(Math.abs(y + np * z) + 1e-9) : Math.max(5 * Math.log10(y + 1e-12) + z * 0.006, -s.snr0 + z * 0.3);
    out.push(-20 + Math.max(-45, i < 5 ? 10 : d));
  }
  return out;
}
const bytesOf = (s: Shot) => writeSor({ wavelengthNm: s.nm, pulseNs: s.pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: s.dx, samplesDb: samples(s), averagingTimeS: 30, events: s.marks ?? [] });

const SHOTS: Array<{ name: string; exp: number; want: 'quiet' | 'lit'; s: Shot }> = [
  { name: 'a1629', exp: 19329, want: 'quiet', s: {pulseNs: 1000, nm: 1625, slope: 0.21187311181100085, dx: 8, recM: 17718.467925767618, len: 15766.862970579416, endRefl: 15, ev: [], snr0: 18.3405743210743, tau: 23.42, seed: 1630, mode: 'uniform', avg: 4, pad: 0, marks: [{distanceM: 15766.862970579416, spliceLossDb: 0, reflectanceDb: -35, slopeDbPerKm: 0.21187311181100085, isEnd: true, kind: 'reflective'}]} },
  { name: 'a4187', exp: 6515, want: 'quiet', s: {pulseNs: 300, nm: 1550, slope: 0.18478879822185262, dx: 1, recM: 5344.548834188834, len: 3995.065451475, endRefl: 20, ev: [], snr0: 15.738243343595709, tau: 9.126000000000001, seed: 4188, mode: 'uniform', avg: 4, pad: 0} },
  { name: 'b2628', exp: 1038, want: 'quiet', s: {pulseNs: 100, nm: 1625, slope: 0.21298261680174618, dx: 1, recM: 1225.3595059819008, len: 949.7444589199032, endRefl: null, ev: [], snr0: 15.20227906015372, tau: 3.5105, seed: 2629, mode: 'uniform', avg: 1, pad: 0} },
  { name: 'h4681', exp: 30000, want: 'lit', s: {pulseNs: 1000, nm: 1310, slope: 0.34, dx: 8, recM: 20000, len: 60000, endRefl: null, ev: [{x: 19795.8, loss: 10, refl: 8}], snr0: 26.8, tau: 12.21, seed: 145118, mode: 'uniform', avg: 1} },
  { name: 'h4285', exp: 30000, want: 'lit', s: {pulseNs: 1000, nm: 1310, slope: 0.34, dx: 8, recM: 20000, len: 60000, endRefl: null, ev: [{x: 19795.8, loss: 10, refl: 8}], snr0: 22.8, tau: 12.21, seed: 132842, mode: 'rect', avg: 1} },
  { name: 'h145', exp: 3000, want: 'lit', s: {pulseNs: 30, nm: 1310, slope: 0.34, dx: 0.5, recM: 2000, len: 6000, endRefl: null, ev: [{x: 1993.874, loss: 5}], snr0: 21.68, tau: 2.3063000000000002, seed: 4502, mode: 'rect', avg: 1} },
  { name: 'h109', exp: 3000, want: 'lit', s: {pulseNs: 30, nm: 1310, slope: 0.34, dx: 0.5, recM: 2000, len: 6000, endRefl: null, ev: [{x: 1963.2440000000001, loss: 2.5}, {x: 1993.874, loss: 2.5}], snr0: 15.68, tau: 2.3063000000000002, seed: 3386, mode: 'rect', avg: 1} },
];

const ctx = testCtx({}, defaultDeps(testConfig({})));
describe('the review shots a1629 to h109', () => {
  for (const c of SHOTS) {
    it(`${c.name}: ${c.want === 'quiet' ? 'cannot tell, the drop named, a longer range asked for' : 'lit to the end of the record, cannot tell'}`, async () => {
      const id = (await analyzeBytes(ctx, bytesOf(c.s), `${c.name}.sor`)).stored.id;
      const a = await withUnits('m', () => deterministicAsk(ctx, { traceId: id, expectedLengthM: c.exp })), text = JSON.stringify(a);
      assert.match(text, /"continuity":"cannot_tell"/, text.slice(0, 800));
      assert.doesNotMatch(text, /"outcome":"(break|reaches_expected)"/, text.slice(0, 800));
      assert.match(a.answer, /longer range/, a.answer);
      if (c.want !== 'quiet') return;
      // (the place to look is the drop, within a pulse width of the true end)
      const at = /The trace drops at ([\d.,]+) (km|m)/.exec(a.answer);
      assert.ok(at, a.answer);
      const m = Number(at[1].replace(/,/g, '')) * (at[2] === 'km' ? 1000 : 1);
      assert.ok(Math.abs(m - c.s.len) <= 0.1021 * c.s.pulseNs + c.s.dx, `${m} against ${c.s.len}`);
      assert.doesNotMatch(a.answer, /at the noise floor from|does not fall to the noise floor until/, a.answer);
    });
  }
});

describe('a real break before a long flat floor stays a break', () => {
  // the review's qp shots: fiber to len, a drop to a flat floor of q dB noise, each sample the mean of corr neighbours
  for (const c of [{ k: 2100, pulseNs: 10000, len: 60000, dx: 8 }, { k: 3444, pulseNs: 10000, len: 60000, dx: 8 }, { k: 2299, pulseNs: 1000, len: 20000, dx: 4 }]) {
    it(`k${c.k}`, () => {
      let k = 0, q = 0, fn = 0, drop = 0, m = 0, corr = 0, drift = 0;
      for (const a of [0, 0.01, 0.05, 0.1, 0.2, 0.3, 0.45, 0.7, 1.5]) for (const b of [0.003, 0.006, 0.02, 0.08]) for (const d of [4, 8, 15, 25]) for (const e of [1.5, 4, 15, 60]) for (const f of [1, 8]) for (const h of [0, 0.2]) for (let i = 0; i < 4; i++) if (++k === c.k) [q, fn, drop, m, corr, drift] = [a, b, d, e, f, h];
      const rec = Math.min(c.len * 4, c.len + m * Math.max(4 * 0.1021 * c.pulseNs, 50)), n = Math.round(rec / c.dx), g = gauss(rng(c.k * 131 + 7));
      const z = Array.from({ length: n + corr }, g);
      const y = Array.from({ length: n }, (_, i) => {
        const x = i * c.dx, f = z.slice(i, i + corr).reduce((u, v) => u + v, 0) / Math.sqrt(corr);
        return i < 5 ? -10 : x < c.len ? -20 - 0.0002 * x + fn * g() : -20 - 0.0002 * c.len - drop - (drift * (x - c.len)) / 1000 + q * f;
      });
      const events: Marks = c.k % 2 === 0 ? [{ distanceM: c.len, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }] : [];
      const t = analyzeTrace(parseSor(writeSor({ wavelengthNm: 1550, pulseNs: c.pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: c.dx, samplesDb: y, averagingTimeS: 30, events })));
      assert.ok(rec - c.len >= 20000 && drift === 0, 'a long flat floor');
      assert.equal(continuityOf(t, 1.4 * c.len), 'break', show(t));
    });
  }
});

describe('a short clipped floor after a break, whatever its clip level is called', () => {
  /** fiber to len, then noise in linear power snrDb under it, clipped at `clip` sigma, each sample the mean of avg neighbours */
  const shot = (o: { pulseNs: number; dx: number; len: number; floorN: number; snrDb: number; clip: number; avg: number; seed: number }) => {
    const g = gauss(rng(o.seed)), n = Math.round(o.len / o.dx) + o.floorN, end = -0.0002 * o.len, np = 10 ** ((end - o.snrDb) / 5), ns = Array.from({ length: n + o.avg }, g);
    const y = Array.from({ length: n }, (_, i) => {
      const x = i * o.dx, z = ns.slice(i, i + o.avg).reduce((u, v) => u + v, 0) / Math.sqrt(o.avg);
      return i < 5 ? -10 : -20 + 5 * Math.log10(Math.max((x < o.len ? 10 ** ((-0.0002 * x) / 5) : 0) + np * z, o.clip * np));
    });
    const events: Marks = [{ distanceM: o.len, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }];
    return analyzeTrace(parseSor(writeSor({ wavelengthNm: 1550, pulseNs: o.pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: o.dx, samplesDb: y, averagingTimeS: 30, events })), { keepResult: true });
  };
  // Accepted (the lead, 2026-12-22): this is a real break, and it can read cannot tell. The samples come back to one lowest value, as a
  // clipped floor does, but reading that as a floor made healthy fibers read break in the middle, which is worse. It must
  // still name the drop, and never read reaches.
  it('80 samples of it in 40,000: too few at the clip level to name it (as proof 3:4072): break or cannot tell at the drop', () => {
    let cannot = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const t = shot({ pulseNs: 300, dx: 1.65, len: 66000, floorN: 80, snrDb: 7.5, clip: 0.5, avg: 8, seed });
      assert.equal((t as unknown as { result: { levels: { floorClipDb: number | null } } }).result.levels.floorClipDb, null);
      const c = continuityOf(t, 70000), end = t.events.filter((e) => e.type === 'end').at(-1)!;
      assert.notEqual(c, 'reaches', `${seed} ${show(t)}`);
      assert.ok(Math.abs(end.xM - 66000) < 31, `${seed} ${show(t)}`);
      if (c === 'cannot_tell') { cannot++; assert.ok(end.flags.includes('quiet-after-drop'), `${seed} ${show(t)}`); }
    }
    assert.ok(cannot > 0, 'none reads cannot tell any more: ask for break again here');
  });
  it('30 samples of it at 10 us and 211 m spacing: fewer than a noise window (as proof 3:1712)', () => {
    const wrong: string[] = [];
    for (let seed = 1; seed <= 8; seed++) {
      const t = shot({ pulseNs: 10000, dx: 211.29, len: 99400, floorN: 30, snrDb: 5, clip: 2, avg: 1, seed });
      if (continuityOf(t, 107000) !== 'break') wrong.push(`${seed} ${show(t)}`);
    }
    assert.deepEqual(wrong, []);
  });
});
