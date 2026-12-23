/**
 * The fourth review of the end-of-record rule (ISC-49, 2.4.1): what is after a drop near the end of a record, a noise
 * floor or fiber still carrying light. Simulated records only (src/multi/sim.ts simShot, src/sor/write.ts writeSor).
 *
 * - H1: a healthy far end with a small drop into a smooth floor that covers little of the record is a far end.
 * - H2: a reflection in the last pulse widths of a lit record does not make it read as noise.
 * - H3: a splitter, or any loss of 3 dB or more, near the end of a lit record is not the end of the light.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnalyzedTrace } from '../src/contract.js';
import { simShot } from '../src/multi/sim.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { continuityOf } from '../src/trace/continuity.js';

function rng(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
type Ev = NonNullable<Parameters<typeof writeSor>[0]['events']>[number];
const END = (x: number, reflectanceDb: number | null = null): Ev => ({ distanceM: x, spliceLossDb: 0, reflectanceDb, slopeDbPerKm: 0.2, isEnd: true, kind: reflectanceDb === null ? 'nonreflective' : 'reflective' });
const read = (samplesDb: number[], events: Ev[] = [], o: { pulseNs?: number; spacingM?: number; nm?: number } = {}): AnalyzedTrace =>
  analyzeTrace(parseSor(writeSor({ wavelengthNm: o.nm ?? 1550, pulseNs: o.pulseNs ?? 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: o.spacingM ?? 1, samplesDb, events, averagingTimeS: 30 })));
const F = (len: number) => ({ t: 'fiber', len });
const show = (t: AnalyzedTrace) => JSON.stringify({ endM: t.endM, events: t.events.map((e) => [e.id, e.type, Math.round(e.xM), e.flags.join('+')]) }).slice(0, 700);
const isLit = (t: AnalyzedTrace) => t.endM === null && t.events.some((e) => e.type === 'end' && e.flags.includes('end-of-record'));

/** what is wrong with a record that must read lit (cannot tell at any longer length, no fiber end), or null */
const litFault = (t: AnalyzedTrace, expectedM: number): string | null => {
  const c = continuityOf(t, expectedM);
  return c === 'cannot_tell' && isLit(t) ? null : `${c} ${show(t)}`;
};
/** what is wrong with a record whose fiber ends at atM, or null */
const endFault = (t: AnalyzedTrace, atM: number, tolM: number): string | null => {
  const c = continuityOf(t, atM);
  return c === 'reaches' && t.endM !== null && Math.abs(t.endM - atM) <= tolM && !t.events.some((e) => e.flags.some((f) => /end-of-record|light-continues|otdr-end-marker/.test(f))) ? null : `${c} ${show(t)}`;
};

/** 0.2 dB/km to 8 km, then a drop of stepDb into a floor of amp dB peak to peak */
const smallStep = (stepDb: number, amp: number, n: number, seed: number): number[] => {
  const r = rng(seed), s: number[] = [];
  for (let i = 0; i < n; i++) s.push(i < 5 ? -10 : i < 8000 ? -20 - 0.0002 * i + (r() - 0.5) * 0.02 : -21.6 - stepDb + (r() - 0.5) * amp);
  return s;
};

describe('H1: a small drop into a smooth floor near the end of the record is the far end', () => {
  for (const [name, step, amp, n, seed] of [['X1', 2, 1.5, 9000, 51], ['X2', 2.5, 1.5, 9000, 52], ['X4', 2, 1.5, 9600, 54], ['X5', 2, 1.5, 10700, 55], ['X6', 2, 0.6, 9000, 56]] as const) {
    it(`${name}: ${step} dB at 8 km, a ${n} m record: the end where the OTDR marked it`, () => {
      assert.equal(endFault(read(smallStep(step, amp, n, seed), [END(8000)]), 8000, 15), null);
    });
  }
  it('sweep: drops of 1.5 to 2.5 dB, a floor over 2 to 40 % of the record', () => {
    const wrong: string[] = [];
    let seed = 700;
    for (const step of [1.5, 2, 2.5]) for (const amp of [0.6, 1.5]) for (const f of [0.02, 0.05, 0.1, 0.15, 0.25, 0.4]) {
      const w = endFault(read(smallStep(step, amp, Math.round(8000 / (1 - f)), ++seed), [END(8000)]), 8000, 15);
      if (w) wrong.push(`${step} dB, ${amp}, ${f}: ${w}`);
    }
    assert.deepEqual(wrong, []);
  });
  it('R1: 10 us at 1310 nm, a reflective end at 60 km, 4 dB over the floor, a 68 km record', () => {
    const r = rng(21515), W = 1022, s: number[] = [];
    for (let i = 0; i < Math.round(68182 / 16); i++) {
      const x = i * 16, fib = -20 - 0.00035 * x + (r() - 0.5) * 0.02, fl = -45 + (r() - 0.5) * 0.6;
      s.push(x < 60000 ? fib : x - 60000 < W ? -26 : Math.max(fl, -26 - (4.343 * (x - 60000 - W)) / (0.46 * W + 3)));
    }
    assert.equal(endFault(read(s, [END(60000, -30)], { pulseNs: 10000, spacingM: 16, nm: 1310 }), 60000, 1100), null);
  });
  it('F1: a fade that meets its floor at 10.2 km of a 12.3 km record is not a lit record', () => {
    const r = rng(61), s: number[] = [];
    for (let i = 0; i < 12300; i++) {
      const a = r(), b = r(), fib = i < 8000 ? -20 - 0.0002 * i : -21.6 - 0.01 * (i - 8000);
      s.push(Math.max(fib + (a - 0.5) * 0.02, -45 + (b - 0.5) * 0.6));
    }
    const t = read(s);
    assert.ok(!t.events.some((e) => e.flags.includes('end-of-record')), show(t));
    assert.ok(t.endM !== null && Math.abs(t.endM - 10192) <= 60, show(t));
  });
});

describe('H2: a reflection in the last pulse widths of a lit record', () => {
  const C = (loss: number, refl: number) => ({ t: 'connector', loss, refl });
  const cases: Array<[string, unknown[], number, number, number, number]> = [
    ['C1', [F(4877), C(0.3, -45), F(5123), { t: 'end', refl: -65 }], 300, 3150, 5000, 10000],
    ['C2', [F(9591), C(0.3, -35), F(10409), { t: 'end', refl: -65 }], 1000, 3276, 10000, 20000],
    ['A1', [F(20000), { t: 'end', refl: -45 }], 1000, 7106, 10200, 20000],
    ['A2', [F(40000), { t: 'end', refl: -14.7 }], 3000, 7109, 20640, 40000],
    ['A3', [F(20000), { t: 'end', refl: -14.7 }], 1000, 7106, 10200, 20000],
    ['A4', [F(80000), { t: 'end', refl: -14.7 }], 10000, 7111, 41600, 80000],
    ['A5', [F(10000), { t: 'end', refl: -14.7 }], 300, 7103, 5040, 10000],
  ];
  for (const [name, elements, pulseNs, seed, rangeM, exp] of cases) {
    it(`${name}: ${pulseNs} ns, a ${rangeM} m range on ${exp} m: cannot tell`, () => {
      assert.equal(litFault(simShot({ elements }, { lambda: 1550, pulseNs, seed, rangeM }).trace, exp), null);
    });
  }
  it('sweep: the far end\'s range alias anywhere in the last 6 pulse widths, 100 ns to 10 us', () => {
    const wrong: string[] = [];
    let seed = 8000;
    for (const [pulseNs, L] of [[100, 5000], [300, 10000], [1000, 20000], [3000, 40000], [10000, 80000]]) for (const refl of [-14.7, -45]) for (let d = 0.5; d <= 6; d += 0.5) {
      const W = 0.1021 * pulseNs, rangeM = Math.round((L + d * W) / 2);
      const w = litFault(simShot({ elements: [F(L), { t: 'end', refl }] }, { lambda: 1550, pulseNs, seed: ++seed, rangeM }).trace, L);
      if (w) wrong.push(`${pulseNs} ns, ${refl} dB, ${d} W: ${w}`);
    }
    assert.deepEqual(wrong, []);
  });
});

describe('H3 and M1: a splitter or a 3 dB loss near the end of a lit record is not the end of the light', () => {
  const S = (a: number, ratio: number, b: number) => [F(a), { t: 'splitter', ratio }, F(b), { t: 'end', refl: -14.7 }];
  it('S1: a 1:8 splitter 150 m before the end of a 5 km record, 100 ns', () => {
    assert.equal(litFault(simShot({ elements: S(4850, 8, 5150) }, { lambda: 1550, pulseNs: 100, seed: 9522, rangeM: 5000 }).trace, 10000), null);
  });
  it('S2: a 1:2 splitter 971 m before the end of a 20 km record, 1 us', () => {
    assert.equal(litFault(simShot({ elements: S(19029, 2, 20971) }, { lambda: 1550, pulseNs: 1000, seed: 9538, rangeM: 20000 }).trace, 40000), null);
  });
  for (const [ratio, seed] of [[4, 9544], [8, 9554]]) it(`M1: a 1:${ratio} splitter 409 m before the end of a 20 km record, 1 us: never reaches or a break`, () => {
    assert.equal(continuityOf(simShot({ elements: S(19591, ratio, 20409) }, { lambda: 1550, pulseNs: 1000, seed, rangeM: 20000 }).trace, 40000), 'cannot_tell');
  });
  it('an unlisted drop of 3.2, 4 or 6 dB at 11.2 to 11.9 km of a lit 12 km record', () => {
    const wrong: string[] = [];
    for (const at of [11200, 11500, 11800, 11900]) for (const drop of [3.2, 4, 6]) {
      const r = rng(at + 10 * drop), s: number[] = [];
      for (let i = 0; i < 12000; i++) s.push(i < 5 ? -10 : -20 - 0.0002 * i - (i >= at ? drop : 0) + (r() - 0.5) * 0.02);
      const c = continuityOf(read(s), 20000);
      if (c !== 'cannot_tell') wrong.push(`${at} m, ${drop} dB: ${c}`);
    }
    assert.deepEqual(wrong, []);
  });
});
