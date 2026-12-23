/**
 * The final review of the end-of-record rule (test/record-ends-lit.test.ts, ISC-49; test/record-ends-lit-review.test.ts):
 * what a lit record still read wrong after it. Simulated records only: the engine's own simulator (src/multi/sim.ts
 * simShot) and records written with writeSor (src/sor/write.ts); no real files.
 *
 * - H1: a reflection on a lit record (a connector, or the range alias of a reflective far end) is not a fall, because
 *   the trace does not stay down past it. Every such record is cannot tell, never reaches or PASS.
 * - M1: a real end with a clean step of 4 dB at a long pulse, into a smooth floor, is read as before: the end where the
 *   OTDR marked it, not a lit record. The floor past it is flat, and fiber is not.
 * - M2: no end is added at a reflection near the end of a lit record.
 * - The sweep: the engine's simulator with the range set short of the fiber (0.3 to 0.9 of it) over far-end reflectance,
 *   pulse and wavelength is always cannot tell; the same shots at 1.5 and 2 times the fiber reach their end and pass.
 * - L1: a gainer (or a section of other fiber) in the last half of a lit record does not make it read as reaching.
 * - L2: a very smooth lit record is not read as clipped at its own last samples.
 * - What the stays-down rule changed on smooth floors and fades, with the answers before it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { simShot } from '../src/multi/sim.js';
import { writeSor } from '../src/sor/write.js';
import { callTool } from '../src/tools/defs.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes, getStored } from '../src/tools/service.js';
import { cable, cablePass, compareTraces, gradeStored } from '../src/tools/workbench.js';
import { continuityOf } from '../src/trace/continuity.js';
import { testConfig, testCtx } from './service-doubles.js';

function rng(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
type Ev = NonNullable<Parameters<typeof writeSor>[0]['events']>[number];
const END = (x: number): Ev => ({ distanceM: x, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' });
const sor = (pulseNs: number, spacingM: number, samplesDb: number[], events: Ev[] = []): Uint8Array =>
  writeSor({ wavelengthNm: 1550, pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM, samplesDb, events, averagingTimeS: 30 });
/** a lit 12 km record at 100 ns and 1 m: 0.2 dB/km, a 0.3 dB step at `at`, and a reflection there (+8 dB for 10 m, then a tail) */
const spiked = (at: number): number[] => {
  const r = rng(21), s: number[] = [];
  for (let i = 0; i < 12000; i++) s.push(i < 5 ? -10 : -20 - 0.0002 * i - (i > at ? 0.3 : 0) + (r() - 0.5) * 0.02);
  [8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 4.8, 2.8, 1.6, 0.8, 0.4].forEach((v, k) => { s[at + k] += v; });
  return s;
};
/** fiber at 0.2 dB/km to `at`, then a step of stepDb into a smooth floor (uniform +/- 0.75 dB), the OTDR's marker at `at` */
const stepped = (pulseNs: number, dx: number, n: number, seed: number, at: number, stepDb: number): Uint8Array => {
  const r = rng(seed), s: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = i * dx;
    s.push(i < 5 ? -10 : x < at ? -20 - 0.0002 * x + (r() - 0.5) * 0.02 : -20 - 0.0002 * at - stepDb + (r() - 0.5) * 1.5);
  }
  return sor(pulseNs, dx, s, [END(at)]);
};
/** a healthy 100 ns, 1 m record: fiber to `at`, then a floor at -45 dB (uniform +/- 0.75 dB) */
const healthy = (n: number, seed: number, at: number): Uint8Array => {
  const r = rng(seed), s: number[] = [];
  for (let i = 0; i < n; i++) s.push(i < 5 ? -10 : i < at ? -20 - 0.0002 * i + (r() - 0.5) * 0.02 : -45 + (r() - 0.5) * 1.5);
  return sor(100, 1, s);
};
const F = (len: number) => ({ t: 'fiber', len });
/** a lit 12 km record at 100 ns and 1 m (seed 21, 0.2 dB/km), gDb brighter from `from` to `to`: a gainer the OTDR
 *  listed (and the loss back at `to`, a section of other fiber, when `to` is inside the record) */
const gained = (from: number, gDb: number, to = Infinity): Uint8Array => {
  const r = rng(21), s: number[] = [];
  for (let i = 0; i < 12000; i++) s.push(i < 5 ? -10 : -20 - 0.0002 * i + (i > from && i < to ? gDb : 0) + (r() - 0.5) * 0.02);
  const ev: Ev[] = [{ distanceM: from, spliceLossDb: -gDb, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: false, kind: 'nonreflective' }];
  if (to < 12000) ev.push({ distanceM: to, spliceLossDb: gDb, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: false, kind: 'nonreflective' });
  return sor(100, 1, s, ev);
};

const ctx = testCtx({}, defaultDeps(testConfig({})));
const idOf = async (b: Uint8Array): Promise<string> => (await analyzeBytes(ctx, b, 'final.sor')).stored.id;
const data = (r: unknown): Record<string, unknown> => {
  const x = r as { ok: boolean; output?: { data: Record<string, unknown> }; error?: string };
  assert.equal(x.ok, true, x.error);
  return x.output!.data;
};
const findFault = async (id: string, expectedM?: number) => data(await callTool('find_fault', { trace_id: id, units: 'm', ...(expectedM !== undefined ? { expected_length_m: expectedM } : {}) }, ctx, 'mcp'));
const short = (d: unknown) => JSON.stringify(d).slice(0, 600);

/** a lit record on every surface: no fiber end, the end of the record at its last sample, cannot tell, no PASS */
async function assertLit(bytes: Uint8Array, expectedM: number): Promise<void> {
  const id = await idOf(bytes);
  const st = await getStored(ctx, id), t = st.trace;
  assert.equal(t.endM, null, short(t.events));
  const rec = t.events.find((e) => e.flags.includes('end-of-record'));
  assert.ok(rec, short(t.events));
  assert.ok(!t.events.some((e) => e.flags.includes('end-near-record-end')), short(t.events));
  const d = await findFault(id, expectedM);
  assert.equal(d.continuity, 'cannot_tell', short(d));
  assert.notEqual(d.grade, 'PASS', short(d));
  assert.doesNotMatch(String(d.why_this_event), /reaches its expected length|No break found/, short(d));
  const g = (await gradeStored(st, { expected_length_m: expectedM })).grade;
  assert.equal(g.pass, false, g.summary);
  assert.equal(g.continuity, 'cannot_tell', g.summary);
}

describe('H1: a reflection on a lit record is not a fall', () => {
  const cases: Array<{ name: string; bytes: () => Uint8Array; exp: number }> = [
    { name: 'S1: simShot 20 km, a reflective far end, 100 ns, an 8 km range (the far end aliased at 4 km)', exp: 20000, bytes: () => simShot({ elements: [F(20000), { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: 100, seed: 3, rangeM: 8000 }).bytes },
    { name: 'T3: simShot 20 km, a -45 dB connector at 6 km, an angled end, an 8 km range', exp: 20000, bytes: () => simShot({ elements: [F(6000), { t: 'connector', loss: 0.3, refl: -45 }, F(14000), { t: 'end', refl: -65 }] }, { lambda: 1550, pulseNs: 100, seed: 5, rangeM: 8000 }).bytes },
    { name: 'U3: simShot 500 m launch fiber, a -55 dB connector, 6 km in all, 30 ns, a 3 km range', exp: 6000, bytes: () => simShot({ elements: [F(500), { t: 'connector', loss: 0.2, refl: -55 }, F(5500), { t: 'end', refl: -65 }] }, { lambda: 1550, pulseNs: 30, seed: 4, rangeM: 3000 }).bytes },
    { name: 'R3: a 12 km record, a reflection and a 0.3 dB step at 10,500 m, listed', exp: 20000, bytes: () => sor(100, 1, spiked(10500), [{ distanceM: 10500, spliceLossDb: 0.3, reflectanceDb: -45, slopeDbPerKm: 0.2, isEnd: false, kind: 'reflective' }]) },
    // more of the engine's own short-range shots with a reflective far end
    { name: 'simShot: a 1 km launch box, 20 km, 100 ns, an 8 km range', exp: 20000, bytes: () => simShot({ elements: [F(1000), { t: 'connector', loss: 0.3, refl: -50 }, F(19000), { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: 100, seed: 4, rangeM: 8000 }).bytes },
    { name: 'simShot: 40 km at 1 us, a 15 km range', exp: 40000, bytes: () => simShot({ elements: [F(40000), { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: 1000, seed: 6, rangeM: 15000 }).bytes },
    { name: 'simShot: 20 km at 1310 nm, 300 ns, a 10 km range', exp: 20000, bytes: () => simShot({ elements: [F(20000), { t: 'end', refl: -14.7 }] }, { lambda: 1310, pulseNs: 300, seed: 7, rangeM: 10000 }).bytes },
    { name: 'simShot: 5 km at 30 ns, a 2 km range', exp: 5000, bytes: () => simShot({ elements: [F(5000), { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: 30, seed: 9, rangeM: 2000 }).bytes },
    { name: 'simShot: a 1 km launch box, 31 km at 1310 nm, 1 us, a 12 km range', exp: 31000, bytes: () => simShot({ elements: [F(1000), { t: 'connector', loss: 0.3, refl: -50 }, F(30000), { t: 'end', refl: -14.7 }] }, { lambda: 1310, pulseNs: 1000, seed: 8, rangeM: 12000 }).bytes },
    { name: 'simShot: 80 km at 10 us, a 40 km range', exp: 80000, bytes: () => simShot({ elements: [F(80000), { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: 10000, seed: 10, rangeM: 40000 }).bytes },
  ];
  for (const c of cases) it(`${c.name}: cannot tell, never reaches or PASS`, () => assertLit(c.bytes(), c.exp));
});

describe('M1: a real end with a clean step at a long pulse, into a smooth floor, reads as before', () => {
  const cases: Array<{ name: string; bytes: () => Uint8Array; atM: number; tolM: number }> = [
    { name: 'L1: 10 us, 4 m, a 4 dB step at 60 km, a 90 km record', bytes: () => stepped(10000, 4, 22500, 93, 60000, 4), atM: 60000, tolM: 1100 },
    { name: 'W1: 1 us, 2 m, a 2.5 dB step at 10 km, a 15 km record', bytes: () => stepped(1000, 2, 7500, 91, 10000, 2.5), atM: 10000, tolM: 110 },
    // controls: read as before on every tree
    { name: 'L2 (control): as L1, a 5 dB step', bytes: () => stepped(10000, 4, 22500, 93, 60000, 5), atM: 60000, tolM: 1100 },
    { name: 'L3 (control): 20 us, 8 m, a 6 dB step at 80 km, a 120 km record', bytes: () => stepped(20000, 8, 15000, 93, 80000, 6), atM: 80000, tolM: 2100 },
    { name: 'L4 (control): as L1, a 120 km record', bytes: () => stepped(10000, 4, 30000, 93, 60000, 4), atM: 60000, tolM: 1100 },
  ];
  for (const c of cases) {
    it(`${c.name}: the end where the OTDR marked it, no end of record, no marker warning`, async () => {
      const id = await idOf(c.bytes());
      const t = (await getStored(ctx, id)).trace;
      assert.ok(t.endM !== null && Math.abs(t.endM - c.atM) <= c.tolM, short(t.events));
      assert.ok(!t.events.some((e) => e.flags.some((f) => f === 'end-of-record' || f === 'light-continues' || f === 'otdr-end-marker')), short(t.events));
      assert.ok(!t.warnings.some((w) => /end-of-fiber marker at .* is not where the light ends|The record ends before the trace reaches the noise floor/.test(w)), short(t.warnings));
      const d = await findFault(id);
      assert.notEqual(d.end_of_record, true, short(d));
      assert.doesNotMatch(String(d.why_this_event), /The record ends at/, short(d));
    });
  }
  // (2.4.1: light is proven to 49 km only, so with its own 60 km the fiber was NOT GRADED already; without a length it no longer says more)
  it('L1: the far end at 60 km, and no PASS with its length or without one', async () => {
    const id = await idOf(stepped(10000, 4, 22500, 93, 60000, 4));
    for (const args of [{}, { expected_length_m: 60000 }]) {
      const g = (await gradeStored(await getStored(ctx, id), args)).grade;
      assert.deepEqual([g.pass, g.notGraded, g.continuity], [false, true, 'cannot_tell'], g.summary);
    }
  });
});

describe('M2: no end is added at a reflection near the end of a lit record', () => {
  const r8 = () => sor(100, 1, spiked(11930));
  it('R8 (a reflection and a 0.3 dB step at 11,930 m of a 12 km record): lit, no end at the reflection', async () => {
    const id = await idOf(r8());
    const t = (await getStored(ctx, id)).trace;
    assert.equal(t.endM, null, short(t.events));
    assert.ok(!t.events.some((e) => e.type === 'end' && Math.abs(e.xM - 11936) < 30), short(t.events));
    assert.ok(!t.warnings.some((w) => /^The trace falls at/.test(w)), short(t.warnings));
    for (const exp of [11000, 20000]) {
      const d = await findFault(id, exp);
      assert.equal(d.continuity, 'cannot_tell', `${exp}: ${short(d)}`);
      assert.notEqual(d.grade, 'PASS', short(d));
    }
  });
  it('R8 with no expected length: the end of the fiber is not seen, never a far end of the light or a PASS', async () => {
    const id = await idOf(r8());
    const d = await findFault(id);
    assert.equal(d.end_of_record, true, short(d));
    assert.equal(d.grade, null, short(d));
    assert.doesNotMatch(String(d.why_this_event), /11,936|Far end of the light/, short(d));
    const g = (await gradeStored(await getStored(ctx, id), {})).grade;
    assert.equal(g.pass, false, g.summary);
    assert.equal(g.notGraded, true, g.summary);
  });
  it('R8 against a healthy 14 km baseline: not a shorter, broken fiber', async () => {
    const base = await idOf(healthy(18000, 12, 14000));
    const cur = await idOf(r8());
    const r = (await compareTraces(ctx, 'baseline', base, cur)).result as { end: { verdict: string }; changes: Array<{ kind: string }> };
    assert.notEqual(r.end.verdict, 'shorter', short(r.end));
    assert.ok(!r.changes.some((c) => c.kind === 'fiber-shorter'), short(r.changes));
    assert.doesNotMatch(JSON.stringify(r), /the fiber is broken there/);
  });
  it('[R8, two healthy 10 km fibers] with no expected length: the batch length comes from the healthy fibers, both pass', async () => {
    const [a, b, c] = [await idOf(r8()), await idOf(healthy(15000, 10, 10000)), await idOf(healthy(15000, 11, 10000))];
    const r = await cable(ctx, { trace_ids: [a, b, c] });
    assert.ok(r.summary.expected.lengthM !== null && Math.abs(r.summary.expected.lengthM - 9984.8) < 15, short(r.summary.expected));
    const row = (id: string) => r.summary.rows.find((x) => x.traceId === id)!;
    assert.ok(['no-end', 'unknown'].includes(row(a).status), short(row(a)));
    for (const id of [b, c]) {
      assert.equal(row(id).status, 'reaches-end', short(row(id)));
      assert.equal(cablePass(r.grades[id]), true);
    }
  });
  it('the side case (the reflection at 11,950 m, inside the last stretch): lit, cannot tell', () => assertLit(sor(100, 1, spiked(11950)), 20000));
});

describe('the sweep: the engine\'s simulator with the range short of the fiber is cannot tell; at 1.5 and 2 times, as before', () => {
  // (fiber length per pulse, as a unit would be set up: 30 ns on 2 km up to 10 us on 80 km)
  const LEN: Record<number, number> = { 30: 2000, 100: 5000, 300: 10000, 1000: 20000, 3000: 40000, 10000: 80000 };
  for (const shape of ['fiber', 'fiber with a -45 dB connector at 15%'] as const) {
    it(`${shape}: far end -14.7, -45 and -65 dB; 30 ns to 10 us; 1310 and 1550 nm; range 0.3 to 0.9 and 1.5, 2 times the fiber`, () => {
      const wrong: string[] = [];
      let seed = shape === 'fiber' ? 100 : 316;
      for (const refl of [-14.7, -45, -65]) for (const pulseNs of [30, 100, 300, 1000, 3000, 10000]) for (const lambda of [1310, 1550]) for (const f of [0.3, 0.5, 0.7, 0.9, 1.5, 2]) {
        seed++;
        const L = LEN[pulseNs], c1 = Math.round(0.15 * L);
        const elements = shape === 'fiber' ? [F(L), { t: 'end', refl }] : [F(c1), { t: 'connector', loss: 0.3, refl: -45 }, F(L - c1), { t: 'end', refl }];
        const t = simShot({ elements }, { lambda, pulseNs, seed, rangeM: Math.round(f * L) }).trace;
        const c = continuityOf(t, L), name = `${refl} dB, ${pulseNs} ns, ${lambda} nm, range ${f} x ${L} m`;
        if (f < 1) {
          if (c !== 'cannot_tell' || t.endM !== null || !t.events.some((e) => e.flags.includes('end-of-record'))) wrong.push(`${name}: ${c}, endM ${t.endM}`);
        } else {
          const tol = Math.max(10, 0.1022 * pulseNs, 0.005 * L);
          if (c !== 'reaches' || t.endM === null || Math.abs(t.endM - L) > tol || t.events.some((e) => e.flags.some((x) => /end-of-record|light-continues|end-near-record-end/.test(x)))) wrong.push(`${name}: ${c}, endM ${t.endM}`);
        }
      }
      assert.deepEqual(wrong, []);
    });
  }
});

describe('L1: a gainer on a lit record does not make it read as reaching', () => {
  const cases: Array<{ name: string; bytes: () => Uint8Array }> = [
    // (281304f and 2eb4e96: reaches, PASS)
    { name: 'G1: a 0.6 dB gainer at 8 km of a 12 km record', bytes: () => gained(8000, 0.6) },
    // (control: cannot tell on 281304f and 2eb4e96 too)
    { name: 'G2: a 0.3 dB gainer at 8 km', bytes: () => gained(8000, 0.3) },
    // in the last quarter of the stretch (2eb4e96: reaches, PASS; 281304f: cannot tell)
    { name: 'a 0.3 dB gainer at 10.6 km', bytes: () => gained(10600, 0.3) },
    { name: 'a 1 dB gainer at 11.3 km, in the last eighth', bytes: () => gained(11300, 1) },
    { name: 'a section of other fiber, 0.3 dB brighter, from 10 km to 11.5 km', bytes: () => gained(10000, 0.3, 11500) },
  ];
  for (const c of cases) it(`${c.name}: cannot tell, never reaches or PASS`, () => assertLit(c.bytes(), 20000));
});

describe('L2: a very smooth lit record is not read as clipped at its own last samples', () => {
  // (the simulator's noise is about 0.002 dB, so many of the last samples sit within 0.0015 dB of the record's minimum;
  // 281304f read that minimum as a display floor and answered reaches. 2eb4e96 already answers cannot tell)
  const Fg = (len: number) => ({ t: 'fiber', len, type: 'G652D' });
  for (const pulseNs of [100, 300]) {
    it(`U4: simShot 500 m launch fiber, a -50 dB connector, 6 km in all, ${pulseNs} ns, a 3 km range: cannot tell`, () =>
      assertLit(simShot({ elements: [Fg(500), { t: 'connector', loss: 0.2, refl: -50 }, Fg(5500), { t: 'end', refl: -65 }] }, { lambda: 1550, pulseNs, seed: 4, rangeM: 3000 }).bytes, 6000));
  }
});

describe('what the stays-down rule changed on smooth floors and fades, with the answers before it', () => {
  it('a break at 0.99 of a 4 km record into a smooth floor, no marker: an end at the drop, not past it (41c4e30 and 281304f: no end, reaches at 8 km)', async () => {
    const r = rng(12118), s: number[] = [];
    for (let i = 0; i < 4000; i++) s.push(i < 5 ? -10 : i < 3960 ? -20 - 0.0002 * i + (r() - 0.5) * 0.02 : -35.8 + (r() - 0.5) * 0.3);
    const t = (await getStored(ctx, await idOf(sor(100, 1, s)))).trace;
    assert.ok(t.endM !== null && Math.abs(t.endM - 3960) <= 15, short(t.events));
    assert.ok(t.events.some((e) => e.type === 'end' && e.flags.includes('end-near-record-end')), short(t.events));
    assert.equal(continuityOf(t, 8000), 'cannot_tell');
    assert.equal(continuityOf(t, 3960), 'reaches');
  });
  /** a 12 km record at 100 ns whose fiber fades at 3 dB/km into a -45 dB floor (+/- 0.15 dB), from about 8.3 km */
  const fade3 = (marker: boolean): Uint8Array => {
    const r = rng(12100), s: number[] = [];
    for (let i = 0; i < 12000; i++) {
      if (i < 5) { s.push(-10); continue; }
      const fib = -20 - 0.003 * i + (r() - 0.5) * 0.02;
      s.push(Math.max(fib, -45 + (r() - 0.5) * 0.3));
    }
    return sor(100, 1, s, marker ? [END(8300)] : []);
  };
  for (const [marker, atM] of [[false, 7837], [true, 8300]] as const) {
    it(`a fade at 3 dB/km into a floor${marker ? ', the OTDR\'s marker at 8.3 km' : ''}: the end at ${atM} m, as on 41c4e30 (281304f: a lit record, light continues)`, async () => {
      const t = (await getStored(ctx, await idOf(fade3(marker)))).trace;
      assert.ok(t.endM !== null && Math.abs(t.endM - atM) <= 5, short(t.events));
      assert.ok(!t.events.some((e) => e.flags.some((f) => f === 'end-of-record' || f === 'light-continues')), short(t.events));
    });
  }
  it('a fade at 8 dB/km into a noisy floor (+/- 0.75 dB): the end at 2.93 km, not a lit record (the floor\'s zigzag is not a gainer)', async () => {
    const r = rng(6100), s: number[] = [];
    for (let i = 0; i < 6000; i++) {
      if (i < 5) { s.push(-10); continue; }
      const fib = -20 - 0.008 * i + (r() - 0.5) * 0.02;
      s.push(Math.max(fib, -45 + (r() - 0.5) * 1.5));
    }
    const t = (await getStored(ctx, await idOf(sor(100, 1, s)))).trace;
    assert.ok(t.endM !== null && Math.abs(t.endM - 2930) <= 5, short(t.events));
    assert.ok(!t.events.some((e) => e.flags.includes('end-of-record')), short(t.events));
  });
});
