/**
 * The review of the end-of-record rule (test/record-ends-lit.test.ts, ISC-49): what it must not touch, and the answers it
 * still had wrong. Simulated records written with writeSor (src/sor/write.ts), no real files; 1550 nm, no launch cable.
 *
 * - H1: a break or a far end with a clean drop near the end of the record (too little record past it for the usual
 *   step window) is read as before: a break (D1 to D4, E1, E2), a fiber that reaches and passes (D6, E3, the OTDR's
 *   marker kept). Controls D5 and D7 were breaks before and after.
 * - C3, C3g: a drop near the end of the record with no event table: never reaches beyond the drop, and the answer names
 *   where the light ends, never the end of the record.
 * - H2: a lit record in a cable batch with no expected length does not set the batch's length.
 * - H3: a lit re-shot is not a shorter, broken fiber against a baseline, and a lit shot is not "another fiber" against
 *   the shot from the other end.
 * - M1: with no expected length a lit record is not a fiber end, a shattered break or a PASS.
 * - M2: a lit record that runs past the expected length is cannot tell on every surface (no floor to prove light against).
 * - M3: a clipped run anywhere but the tail does not hide a lit record.
 * - The fiber's own slope: a 1310 nm or 850 nm multimode fiber's fall along a lit record is not read as a drop (the lit
 *   test measures the trace's own slope), and a break near the end of the record at those wavelengths is still a break.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { writeSor } from '../src/sor/write.js';
import { callTool } from '../src/tools/defs.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes, getStored } from '../src/tools/service.js';
import { cable, cablePass, compareTraces, gradeStored, traceQuality } from '../src/tools/workbench.js';
import { withUnits } from '../src/units.js';
import { testConfig, testCtx } from './service-doubles.js';

function rng(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

interface Shape {
  /** record length, display m */
  lengthM: number;
  spacingM?: number;
  seed: number;
  /** where the light drops to the floor (display m); none: lit to the end of the record */
  breakAt?: number;
  /** fiber attenuation, dB/km */
  dbPerKm?: number;
  /** the floor's spread: uniform +/- half of it (dB) */
  floorSpreadDb?: number;
  /** samples clipped at -60 dB right after the front */
  clipN?: number;
  /** samples set to a level by hand */
  set?: Array<[number, number, number]>;
}
function samples(s: Shape): number[] {
  const dx = s.spacingM ?? 1, n = Math.round(s.lengthM / dx), r = rng(s.seed), out: number[] = [];
  const slope = (s.dbPerKm ?? 0.2) / 1000, spread = s.floorSpreadDb ?? 1.5, clip = s.clipN ?? 0;
  for (let i = 0; i < n; i++) {
    const x = i * dx;
    out.push(i < 5 ? -10 : i < 5 + clip ? -60 : x < (s.breakAt ?? Infinity) ? -20 - slope * x + (r() - 0.5) * 0.02 : -45 + (r() - 0.5) * spread);
  }
  for (const [a, b, v] of s.set ?? []) for (let i = a; i <= b; i++) out[i] = v;
  return out;
}
type Ev = NonNullable<Parameters<typeof writeSor>[0]['events']>[number];
const END = (x: number, reflDb: number | null = null): Ev => ({ distanceM: x, spliceLossDb: 0, reflectanceDb: reflDb, slopeDbPerKm: 0.2, isEnd: true, kind: reflDb === null ? 'nonreflective' : 'reflective' });
const bytesOf = (s: Shape, pulseNs: number, events: Ev[] = [], wavelengthNm = 1550): Uint8Array =>
  writeSor({ wavelengthNm, pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: s.spacingM ?? 1, samplesDb: samples(s), events, averagingTimeS: 30 });

const ctx = testCtx({}, defaultDeps(testConfig({})));
const idOf = async (b: Uint8Array): Promise<string> => (await analyzeBytes(ctx, b, 'review.sor')).stored.id;
const data = (r: unknown): Record<string, unknown> => {
  const x = r as { ok: boolean; output?: { data: Record<string, unknown> }; error?: string };
  assert.equal(x.ok, true, x.error);
  return x.output!.data;
};
const findFault = async (id: string, expectedM?: number) => data(await callTool('find_fault', { trace_id: id, units: 'm', ...(expectedM !== undefined ? { expected_length_m: expectedM } : {}) }, ctx, 'mcp'));
const ask = async (id: string, expectedM?: number) => {
  const { deterministicAsk } = await import('../src/agent/deterministic.js');
  return deterministicAsk(ctx, { traceId: id, ...(expectedM !== undefined ? { expectedLengthM: expectedM } : {}) });
};
const short = (d: unknown) => JSON.stringify(d).slice(0, 500);

describe('H1: a clean drop near the end of the record is read as before', () => {
  const breaks: Array<{ name: string; bytes: () => Uint8Array; exp: number; atM: number; tolM: number }> = [
    { name: 'D1: 1 us, an end marker on a 25 dB drop at 3,000 m, a 3,600 m record', bytes: () => bytesOf({ lengthM: 3600, seed: 51, breakAt: 3000 }, 1000, [END(3000)]), exp: 10000, atM: 3000, tolM: 110 },
    { name: 'D2: as D1, a 3,700 m record', bytes: () => bytesOf({ lengthM: 3700, seed: 52, breakAt: 3000 }, 1000, [END(3000)]), exp: 10000, atM: 3000, tolM: 110 },
    { name: 'D3: as D1, a reflection at the break', bytes: () => bytesOf({ lengthM: 3600, seed: 53, breakAt: 3000, set: [[3000, 3002, -25]] }, 1000, [END(3000, -40)]), exp: 10000, atM: 3000, tolM: 110 },
    { name: 'D4: 100 ns, an end marker at 3,000 m, a 3,070 m record', bytes: () => bytesOf({ lengthM: 3070, seed: 54, breakAt: 3000 }, 100, [END(3000)]), exp: 10000, atM: 3000, tolM: 15 },
    { name: 'E1: 1 us, an end marker at 3,000 m, a 3,350 m record', bytes: () => bytesOf({ lengthM: 3350, seed: 61, breakAt: 3000 }, 1000, [END(3000)]), exp: 10000, atM: 3000, tolM: 110 },
    { name: 'E2: 10 us, 4 m spacing, an end marker at 60 km, a 65 km record', bytes: () => bytesOf({ lengthM: 65000, spacingM: 4, seed: 61, breakAt: 60000 }, 10000, [END(60000)]), exp: 80000, atM: 60000, tolM: 1100 },
    // controls: breaks before and after the end-of-record rule
    { name: 'D5 (control): 100 ns, an end marker at 3,000 m, a 3,100 m record', bytes: () => bytesOf({ lengthM: 3100, seed: 55, breakAt: 3000 }, 100, [END(3000)]), exp: 10000, atM: 3000, tolM: 15 },
    { name: 'D7 (control): as D1 with a wider floor (about 0.58 dB spread)', bytes: () => bytesOf({ lengthM: 3600, seed: 57, breakAt: 3000, floorSpreadDb: 2 }, 1000, [END(3000)]), exp: 10000, atM: 3000, tolM: 110 },
  ];
  for (const c of breaks) {
    it(`${c.name}: a break, FAIL, no end-of-record flag, no false marker warning`, async () => {
      const id = await idOf(c.bytes());
      const t = (await getStored(ctx, id)).trace;
      assert.ok(!t.events.some((e) => e.flags.includes('end-of-record') || e.flags.includes('light-continues')), short(t.events));
      assert.ok(!t.warnings.some((w) => /not where the light ends|The record ends before the trace reaches the noise floor/.test(w)), t.warnings.join(' | '));
      const d = await findFault(id, c.exp);
      assert.equal(d.continuity, 'break', short(d));
      assert.equal(d.outcome, 'break', short(d));
      assert.equal((d.grade as { pass: boolean }).pass, false, short(d));
      const f = d.finding as { display_m: number };
      assert.ok(Math.abs(f.display_m - c.atM) <= c.tolM, short(d));
    });
  }

  const healthy: Array<{ name: string; bytes: () => Uint8Array; exp: number; atM: number; tolM: number; marker: boolean }> = [
    { name: 'D6: 1 us, a healthy end at 10,000 m, a 10,600 m record', bytes: () => bytesOf({ lengthM: 10600, seed: 56, breakAt: 10000 }, 1000, [END(10000)]), exp: 10000, atM: 10000, tolM: 110, marker: true },
    { name: 'E3: 10 us, 4 m spacing, a healthy 75 km fiber on an 80 km range', bytes: () => bytesOf({ lengthM: 80000, spacingM: 4, seed: 61, breakAt: 75000 }, 10000, [END(75000)]), exp: 75000, atM: 75000, tolM: 1100, marker: true },
  ];
  for (const c of healthy) {
    it(`${c.name}: reaches and passes at the OTDR's end, the marker kept, no end-not-found`, async () => {
      const id = await idOf(c.bytes());
      const st = await getStored(ctx, id);
      const t = st.trace;
      assert.ok(!t.events.some((e) => e.flags.includes('end-of-record') || e.flags.includes('light-continues')), short(t.events));
      assert.ok(!t.warnings.some((w) => /not where the light ends|The record ends before the trace reaches the noise floor/.test(w)), t.warnings.join(' | '));
      assert.ok(t.endM !== null && Math.abs(t.endM - c.atM) <= c.tolM, String(t.endM));
      const d = await findFault(id, c.exp);
      assert.equal(d.continuity, 'reaches', short(d));
      assert.equal((d.grade as { pass: boolean }).pass, true, short(d));
      assert.doesNotMatch(String(d.why_this_event), /not confirmed/, short(d));
      const g = await gradeStored(st, { expected_length_m: c.exp });
      assert.equal(g.grade.pass, true, g.grade.summary);
      const q = await traceQuality(ctx, id, { expected_length_m: c.exp });
      assert.ok(!q.findings.some((x) => x.code === 'end-not-found'), short(q.findings));
    });
  }
});

describe('C3, C3g: a drop near the end of the record with no event table names where the light ends', () => {
  const cases: Array<{ name: string; bytes: () => Uint8Array; exp: number; atM: number; tolM: number }> = [
    { name: 'C3: 100 ns, a drop at 3,000 m, a 3,060 m record', bytes: () => bytesOf({ lengthM: 3060, seed: 33, breakAt: 3000 }, 100), exp: 10000, atM: 3000, tolM: 15 },
    { name: 'C3: 100 ns, a drop at 3,000 m, a 3,070 m record', bytes: () => bytesOf({ lengthM: 3070, seed: 34, breakAt: 3000 }, 100), exp: 10000, atM: 3000, tolM: 15 },
    { name: 'C3: 100 ns, a drop at 3,000 m, a 3,100 m record', bytes: () => bytesOf({ lengthM: 3100, seed: 35, breakAt: 3000 }, 100), exp: 10000, atM: 3000, tolM: 15 },
    { name: 'C3g: 1 us, a healthy end at 10,000 m, a 10,600 m record', bytes: () => bytesOf({ lengthM: 10600, seed: 39, breakAt: 10000 }, 1000), exp: 10000, atM: 10000, tolM: 110 },
  ];
  for (const c of cases) {
    it(`${c.name}: the light end named at the drop, never the end of the record`, async () => {
      const id = await idOf(c.bytes());
      const t = (await getStored(ctx, id)).trace;
      assert.ok(!t.events.some((e) => e.flags.includes('end-of-record')), short(t.events));
      const a = await ask(id, c.exp);
      assert.doesNotMatch(a.answer, /the record ends at|seen to the end of the record/i, a.answer);
      const d = await findFault(id, c.exp);
      if (c.exp > c.atM + 1000) assert.notEqual(d.continuity, 'reaches', short(d));
      const end = t.events.find((e) => e.type === 'end');
      assert.ok(end && Math.abs(end.xM - c.atM) <= c.tolM, short(t.events));
    });
  }
});

describe('H2: a lit record in a cable batch with no expected length', () => {
  const lit = () => bytesOf({ lengthM: 12000, seed: 21 }, 100);
  const h1 = () => bytesOf({ lengthM: 15000, seed: 10, breakAt: 10000 }, 100);
  const h2 = () => bytesOf({ lengthM: 15000, seed: 11, breakAt: 10000 }, 100);
  it('[lit, h1, h2]: the batch length comes from the healthy fibers, both reach and pass, the lit row has no end', async () => {
    const [a, b, c] = [await idOf(lit()), await idOf(h1()), await idOf(h2())];
    const r = await cable(ctx, { trace_ids: [a, b, c] });
    assert.ok(r.summary.expected.lengthM !== null && Math.abs(r.summary.expected.lengthM - 9984.8) < 15, short(r.summary.expected));
    const row = (id: string) => r.summary.rows.find((x) => x.traceId === id)!;
    assert.ok(['no-end', 'unknown'].includes(row(a).status), short(row(a)));
    assert.equal(cablePass(r.grades[a]), null);
    for (const id of [b, c]) {
      assert.equal(row(id).status, 'reaches-end', short(row(id)));
      assert.equal(cablePass(r.grades[id]), true);
    }
  });
  it('control [h1, h2]: both reach and pass', async () => {
    const [b, c] = [await idOf(h1()), await idOf(h2())];
    const r = await cable(ctx, { trace_ids: [b, c] });
    for (const id of [b, c]) {
      assert.equal(r.summary.rows.find((x) => x.traceId === id)!.status, 'reaches-end');
      assert.equal(cablePass(r.grades[id]), true);
    }
  });
});

describe('H3: a lit shot against a baseline and against the shot from the other end', () => {
  it('baseline: a 3 km re-shot still lit at its end is not a shorter, broken fiber', async () => {
    const base = await idOf(bytesOf({ lengthM: 15000, seed: 10, breakAt: 10000 }, 100));
    const cur = await idOf(bytesOf({ lengthM: 3000, seed: 11 }, 100));
    const out = await compareTraces(ctx, 'baseline', base, cur);
    const r = out.result as { end: { verdict: string; why?: string }; changes: Array<{ kind: string }> };
    assert.notEqual(r.end.verdict, 'shorter', short(r.end));
    assert.ok(!r.changes.some((c) => c.kind === 'fiber-shorter'), short(r.changes));
    assert.doesNotMatch(JSON.stringify(r), /the fiber is broken there/);
  });
  it('bidirectional: a lit 3 km A shot against a full B shot is not refused as another fiber', async () => {
    const a = await idOf(bytesOf({ lengthM: 3000, seed: 11 }, 100));
    const b = await idOf(bytesOf({ lengthM: 15000, seed: 12, breakAt: 10000 }, 100));
    const out = await compareTraces(ctx, 'bidirectional', a, b);
    const r = out.result as { length: { agree: boolean | null } };
    assert.notEqual(r.length.agree, false, short(r.length));
  });
});

describe('M1: a lit record with no expected length', () => {
  it('case B (a 3 km record): no fiber end, no break words, no PASS; the record end named and a longer range next', async () => {
    const id = await idOf(bytesOf({ lengthM: 3000, seed: 11 }, 100));
    const d = await findFault(id);
    assert.equal(d.grade, null, short(d));
    assert.equal(d.confidence, 'low', short(d));
    assert.equal(d.end_of_record, true, short(d));
    assert.match(String(d.why_this_event), /The record ends at 2,999(\.0)? m before the trace reaches the noise floor/, short(d));
    assert.doesNotMatch(String(d.why_this_event), /The fiber ends at|shattered|break/, short(d));
    assert.match((d.next_steps as string[])[0], /longer range/, short(d));
    assert.ok((d.warnings as string[] | undefined ?? []).some((w) => /^The record ends before the trace reaches the noise floor/.test(w)), short(d));
    const desc = data(await callTool('describe_event', { trace_id: id, event_id: 'end', units: 'm' }, ctx, 'mcp'));
    assert.equal(desc.grade, null, short(desc));
    assert.doesNotMatch(String(desc.why_this_event), /The fiber ends at|shattered/, short(desc));
    const st = await getStored(ctx, id);
    const g = (await gradeStored(st, {})).grade;
    assert.equal(g.pass, false, g.summary);
    assert.equal(g.notGraded, true, g.summary);
    assert.equal(g.continuity, 'cannot_tell', g.summary);
    assert.match(g.reasons.join(' '), /The record ends at 2,999(\.0)? m before the trace reaches the noise floor/, g.reasons.join(' '));
  });
  // (the /v1/ask headline, src/agent/deterministic.ts headlineFromCompact: the distance follows the unit)
  const headline: Record<'m' | 'ft', string> = {
    m: 'The end of the fiber is not seen: the record ends at 2,999.0 m (+/- 10.2 m), event eng-2, before the trace reaches the noise floor. This is not proof of a break. Shoot again with a longer range (1.5 to 2 times the fiber length).',
    ft: 'The end of the fiber is not seen: the record ends at 9,839 ft (1.86 mi) (+/- 33.5 ft), event eng-2, before the trace reaches the noise floor. This is not proof of a break. Shoot again with a longer range (1.5 to 2 times the fiber length).',
  };
  for (const units of ['m', 'ft'] as const) {
    it(`case B: the /v1/ask headline names the record end, not the far end of the light (${units})`, async () => {
      const id = await idOf(bytesOf({ lengthM: 3000, seed: 11 }, 100));
      const a = await withUnits(units, () => ask(id));
      assert.equal(a.headline, headline[units]);
      assert.doesNotMatch(a.answer, /PASS|Far end of the light|The fiber ends at/, a.answer);
    });
  }
});

describe('M2: a lit record that runs past the expected length is cannot tell on every surface', () => {
  const cases = [
    { name: 'C2: a 60 km record, still lit, expected 20 km', bytes: () => bytesOf({ lengthM: 60000, seed: 31 }, 100), exp: 20000 },
    { name: 'C2b: a 30 km record at 0.35 dB/km, still lit, expected 10 km', bytes: () => bytesOf({ lengthM: 30000, seed: 32, dbPerKm: 0.35 }, 100), exp: 10000 },
  ];
  for (const c of cases) {
    it(`${c.name}: cannot tell, not graded, low confidence, never reaches`, async () => {
      const id = await idOf(c.bytes());
      const d = await findFault(id, c.exp);
      assert.equal(d.continuity, 'cannot_tell', short(d));
      assert.equal(d.reaches_expected_length, false, short(d));
      assert.equal(d.grade, null, short(d));
      assert.equal(d.confidence, 'low', short(d));
      const a = await ask(id, c.exp);
      assert.doesNotMatch(a.answer, /No break found|reaches its expected length|PASS/, a.answer);
      const g = await gradeStored(await getStored(ctx, id), { expected_length_m: c.exp });
      assert.deepEqual([g.grade.notGraded, g.grade.continuity], [true, 'cannot_tell'], g.grade.summary);
    });
  }
});

describe('M3: a clipped run after the front does not hide a lit record', () => {
  for (const clipN of [0, 8, 20]) {
    it(`${clipN} samples clipped at -60 dB after the front: cannot tell, the record end named`, async () => {
      const id = await idOf(bytesOf({ lengthM: 3000, seed: 77, clipN }, 100));
      const d = await findFault(id, 10000);
      assert.equal(d.continuity, 'cannot_tell', short(d));
      assert.equal(d.end_of_record, true, short(d));
      assert.equal(d.light_ends_past_launch_m, 2999, short(d));
      assert.equal(d.grade, null, short(d));
    });
  }
});

describe("the fiber's own slope: 1310 nm and 850 nm multimode", () => {
  const lit = [
    { name: '1310 nm, 1 us, 0.33 dB/km, a 12 km record, still lit, expected 20 km', bytes: () => bytesOf({ lengthM: 12000, seed: 81, dbPerKm: 0.33 }, 1000, [], 1310), exp: 20000, lastM: 11999 },
    { name: '850 nm multimode, 1 us, 3 dB/km, a 5 km record, still lit, expected 8 km', bytes: () => bytesOf({ lengthM: 5000, seed: 82, dbPerKm: 3 }, 1000, [], 850), exp: 8000, lastM: 4999 },
  ];
  for (const c of lit) {
    it(`${c.name}: the fiber's own fall is not a drop; cannot tell, the record end named`, async () => {
      const id = await idOf(c.bytes());
      const t = (await getStored(ctx, id)).trace;
      assert.equal(t.endM, null, short(t.events));
      assert.ok(t.events.some((e) => e.type === 'end' && e.flags.includes('end-of-record') && Math.abs(e.xM - c.lastM) < 1), short(t.events));
      const d = await findFault(id, c.exp);
      assert.equal(d.continuity, 'cannot_tell', short(d));
      assert.equal(d.end_of_record, true, short(d));
      assert.equal(d.grade, null, short(d));
      assert.equal(d.confidence, 'low', short(d));
    });
  }
  const breaks = [
    { name: '850 nm multimode, 1 us, 3 dB/km, an end marker on a drop at 3,000 m, a 3,600 m record', bytes: () => bytesOf({ lengthM: 3600, seed: 83, dbPerKm: 3, breakAt: 3000 }, 1000, [END(3000)], 850), exp: 5000 },
    { name: '1310 nm, 1 us, 0.33 dB/km, an end marker on a drop at 3,000 m, a 3,600 m record', bytes: () => bytesOf({ lengthM: 3600, seed: 84, dbPerKm: 0.33, breakAt: 3000 }, 1000, [END(3000)], 1310), exp: 10000 },
  ];
  for (const c of breaks) {
    it(`${c.name}: still a break, FAIL`, async () => {
      const id = await idOf(c.bytes());
      const t = (await getStored(ctx, id)).trace;
      assert.ok(!t.events.some((e) => e.flags.includes('end-of-record') || e.flags.includes('light-continues') || e.flags.includes('end-near-record-end')), short(t.events));
      const d = await findFault(id, c.exp);
      assert.equal(d.continuity, 'break', short(d));
      assert.equal(d.outcome, 'break', short(d));
      assert.equal((d.grade as { pass: boolean } | null)?.pass, false, short(d));
      assert.ok(Math.abs(((d.finding as { display_m: number }).display_m) - 3000) <= 110, short(d));
    });
  }
});
