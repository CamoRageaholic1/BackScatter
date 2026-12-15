/**
 * A record that stops before the expected far end while the trace is still well above the noise floor (the range set
 * shorter than the fiber, a common field mistake). The trace shows light to the end of the record and no further, so
 * one trace cannot tell a break there from a fiber that goes on (ISC-49): every verdict surface answers cannot tell,
 * names the end of the record as where the light is last seen, carries no grade and never reads PASS, reaches or Break,
 * at low confidence, with the next step to shoot again with a longer range. The same holds when the OTDR's end marker
 * sits before the end of the record with the trace going on past it (B8, B9), and when the record runs past the expected
 * length without reaching the floor (B10: nothing proves the light against a floor). A record with a clean drop to the
 * floor is read as before: a break (B5, B6, B11) or a fiber that reaches (B12). Simulated records written with writeSor
 * (src/sor/write.ts): no real files. 1550 nm, 100 ns, 1 m spacing, 0.2 dB/km clean fiber, expected length 10,000 m (no
 * launch cable).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { writeSor } from '../src/sor/write.js';
import { callTool } from '../src/tools/defs.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { cable, cablePass } from '../src/tools/workbench.js';
import { KEY, testConfig, testCtx } from './service-doubles.js';

const EXP = 10000;

/** A small seeded generator, so every record is the same on every run. */
function rng(seed: number): () => number {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

/** n samples (1 m each): the front, then clean fiber at 0.2 dB/km; from breakAt on, the noise floor. */
function fiber(n: number, seed: number, breakAt = Infinity): number[] {
  const r = rng(seed), s: number[] = [];
  for (let i = 0; i < n; i++) s.push(i < 5 ? -10 : i < breakAt ? -20 - 0.0002 * i + (r() - 0.5) * 0.02 : -45 + (r() - 0.5) * 1.5);
  return s;
}

type Ev = NonNullable<Parameters<typeof writeSor>[0]['events']>[number];
const record = (samples: number[], events: Ev[]): Uint8Array =>
  writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: samples, events, averagingTimeS: 30 });

const FRONT: Ev = { distanceM: 0, spliceLossDb: 0, reflectanceDb: -45, slopeDbPerKm: 0.2, isEnd: false, kind: 'reflective' };

/** Records that stop while the trace is still lit, with where the light is last seen (the last sample, display m). */
const LIT: Array<{ name: string; bytes: () => Uint8Array; lastM: number }> = [
  { name: 'B: a 3 km record, no event table', bytes: () => record(fiber(3000, 11), []), lastM: 2999 },
  { name: 'B2: a 3 km record, a table with the front only', bytes: () => record(fiber(3000, 12), [FRONT]), lastM: 2999 },
  { name: 'B3: an 8 km record, no event table', bytes: () => record(fiber(8000, 13), []), lastM: 7999 },
  {
    name: "B4: a 3 km record, the OTDR's end marker at 10 km (past its last sample)",
    bytes: () => record(fiber(3000, 5), [{ distanceM: 10000, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' }]),
    lastM: 2999,
  },
  {
    name: "B7: a 3 km record, the OTDR's end marker at its last sample",
    bytes: () => record(fiber(3000, 6), [{ distanceM: 2999, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }]),
    lastM: 2999,
  },
  {
    name: "B8: a 3 km record, the OTDR's end marker 100 m before its last sample, the trace going on past it",
    bytes: () => record(fiber(3000, 23), [{ distanceM: 2900, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }]),
    lastM: 2999,
  },
  {
    name: "B9: a 12 km record, the OTDR's end marker at 3 km, the trace going on past it to the end of the record",
    bytes: () => record(fiber(12000, 22), [{ distanceM: 3000, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }]),
    lastM: 11999,
  },
  // (lit past the expected length, but with no floor in the record nothing proves the light against one: no reaching)
  { name: 'B10: a 12 km record, no event table, still lit at its end, past the expected length', bytes: () => record(fiber(12000, 21), []), lastM: 11999 },
];

/** Records with a clean drop to the noise floor at 3 km, well inside a 12 km record: a break, as before. */
const BROKEN: Array<{ name: string; bytes: () => Uint8Array }> = [
  { name: "B5: a 12 km record, a clean drop at 3 km, the OTDR's end marker at 10 km", bytes: () => record(fiber(12000, 7, 3000), [{ distanceM: 10000, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' }]) },
  { name: 'B6: a 12 km record, a clean drop at 3 km, no event table', bytes: () => record(fiber(12000, 8, 3000), []) },
  // (only 400 m of floor at the end of the record: still a floor, still a break)
  { name: 'B11: a 3.4 km record, a clean drop at 3 km, no event table', bytes: () => record(fiber(3400, 9, 3000), []) },
];
/** A record with a clean drop to the floor at the expected length: the fiber reaches, as before. */
const HEALTHY = { name: 'B12: a 15 km record, a clean drop at 10 km, no event table', bytes: () => record(fiber(15000, 10, 10000), []) };

const dataOf = (r: unknown): Record<string, unknown> => {
  const x = r as { ok: boolean; output?: { data: Record<string, unknown> }; error?: string };
  assert.equal(x.ok, true, x.error);
  return x.output!.data;
};
/** The text of a cannot-tell answer never claims a break, a pass or reaching. */
const NOT_A_VERDICT = /PASS|FAIL|Break:|No break found|reaches its expected length|\(break\)/;

describe('a record that ends before the trace reaches the noise floor: cannot tell (ISC-49)', () => {
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  const ids = new Map<string, string>();
  const idOf = async (c: { name: string; bytes: () => Uint8Array }): Promise<string> => {
    if (!ids.has(c.name)) ids.set(c.name, (await analyzeBytes(ctx, c.bytes(), 'lit.sor')).stored.id);
    return ids.get(c.name)!;
  };

  describe('the analysis: the end of the light is the end of the record, unconfirmed, and the trace says the range may be short', () => {
    for (const c of LIT) {
      it(c.name, async () => {
        const t = (await analyzeBytes(ctx, c.bytes(), 'lit.sor')).stored.trace;
        const ends = t.events.filter((e) => e.type === 'end' && e.flags.includes('end-of-record'));
        assert.equal(ends.length, 1);
        assert.ok(Math.abs(ends[0].xM - c.lastM) < 1, String(ends[0].xM));
        assert.ok(ends[0].flags.includes('end-unconfirmed'));
        assert.ok(t.warnings.some((w) => /^The record ends before the trace reaches the noise floor/.test(w)), t.warnings.join(' | '));
        // (the end of the record is not the fiber's length: no range-to-length warning from it)
        assert.ok(!t.warnings.some((w) => /less than 1\.5 times the fiber length/.test(w)));
      });
    }
  });

  describe('MCP find_fault and describe_event: cannot tell, no grade, low confidence, the end of the record named, a longer range next', () => {
    for (const c of LIT) {
      it(c.name, async () => {
        const id = await idOf(c);
        for (const [tool, args] of [['find_fault', {}], ['describe_event', { event_id: 'end' }]] as const) {
          const d = dataOf(await callTool(tool, { trace_id: id, expected_length_m: EXP, units: 'm', ...args }, ctx, 'mcp'));
          const why = `${tool}: ${JSON.stringify(d).slice(0, 400)}`;
          assert.equal(d.continuity, 'cannot_tell', why);
          assert.equal(d.reaches_expected_length, false, why);
          assert.notEqual(d.outcome, 'break', why);
          assert.equal(d.grade, null, why);
          assert.equal(d.confidence, 'low', why);
          assert.equal(d.far_end_not_confirmed, true, why);
          assert.equal(d.end_of_record, true, why);
          assert.equal(d.light_ends_past_launch_m, c.lastM, why);
          assert.ok((d.next_steps as string[]).some((s) => /longer range/.test(s)), why);
          // (the pick's reason says the record ends there, never "the most likely break" or "reaches its expected end")
          if (tool === 'find_fault') assert.match(String(d.why_this_event), /^The record ends at /, why);
          assert.doesNotMatch(String(d.why_this_event), /most likely break|reaches its expected end/, why);
        }
      });
    }
  });

  describe('/v1/ask (deterministic) and POST /v1/traces/:id/grade over HTTP: cannot tell, not graded, never PASS', () => {
    let app: Awaited<ReturnType<typeof buildApp>>;
    const auth = { authorization: `Bearer ${KEY}` };
    before(async () => {
      app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: defaultDeps(testConfig({})), logger: false });
    });
    after(async () => {
      await app.close();
    });
    for (const c of LIT) {
      it(c.name, async () => {
        const up = (await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(c.bytes()) })).json() as { id: string };
        const res = await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: up.id, deterministic_only: true, expected_length_m: EXP, units: 'm' } });
        assert.equal(res.statusCode, 200);
        const ask = res.json() as { answer: string; headline: string; outcome: string; grade: unknown; nextSteps: string[]; finding: { continuity?: string; confidence: string; reaches_expected: boolean | null } };
        const why = ask.answer;
        assert.equal(ask.finding.continuity, 'cannot_tell', why);
        assert.equal(ask.finding.reaches_expected, false, why);
        assert.equal(ask.finding.confidence, 'low', why);
        assert.notEqual(ask.outcome, 'break', why);
        assert.equal(ask.grade, null, why);
        assert.doesNotMatch(ask.answer, NOT_A_VERDICT, why);
        // the headline names where the light is last seen, the end of the record, and the next step is a longer range
        const where = c.lastM >= 10000 ? `${(c.lastM / 1000).toFixed(3)} km` : `${c.lastM.toLocaleString('en-US')}.0 m`;
        assert.ok(ask.headline.startsWith(`The far end is not confirmed: the record ends at ${where} `), why);
        assert.match(ask.headline, /before the trace reaches the noise floor/, why);
        assert.match(ask.headline, /Shoot again with a longer range\.$/, why);
        assert.ok(ask.nextSteps.some((s) => /^The record ends before the trace reaches the noise floor: shoot again with a longer range/.test(s)), why);
        const g = await app.inject({ method: 'POST', url: `/v1/traces/${up.id}/grade`, headers: auth, payload: { expected_length_m: EXP } });
        assert.equal(g.statusCode, 200);
        const gr = (g.json() as { grade: { pass: boolean; notGraded?: true; continuity?: string; summary: string } }).grade;
        assert.deepEqual([gr.pass, gr.notGraded, gr.continuity], [false, true, 'cannot_tell'], gr.summary);
        assert.match(gr.summary, /^NOT GRADED/);
      });
    }
  });

  describe('the cable batch: status unknown, flagged far-end-not-confirmed, not graded (pass null)', () => {
    for (const c of LIT) {
      it(c.name, async () => {
        // (each record beside a control break, so the batch is a real batch of two)
        const id = await idOf(c), brk = await idOf(BROKEN[1]);
        const r = await cable(ctx, { trace_ids: [id, brk], expected_length_m: EXP });
        const row = r.summary.rows.find((x) => x.traceId === id)!;
        const why = JSON.stringify(row).slice(0, 300);
        assert.equal(row.status, 'unknown', why);
        assert.ok(row.flags.includes('far-end-not-confirmed'), why);
        const g = r.grades[id] as { notGraded?: true; continuity?: string; summary: string };
        assert.equal(cablePass(r.grades[id]), null, why);
        assert.deepEqual([g.notGraded, g.continuity], [true, 'cannot_tell'], why);
        assert.doesNotMatch(g.summary, /PASS|FAIL/, why);
        assert.equal(r.summary.rows.find((x) => x.traceId === brk)!.status, 'short');
      });
    }
  });

  describe('control: a clean drop to the floor is read as before (a break, or a fiber that reaches), on the finding and the cable batch', () => {
    for (const c of BROKEN) {
      it(c.name, async () => {
        const st = (await analyzeBytes(ctx, c.bytes(), 'brk.sor')).stored;
        assert.ok(!st.trace.events.some((e) => e.flags.includes('end-of-record')));
        const f = await findFault(ctx, { traceId: st.id, expectedLengthM: EXP });
        assert.equal(f.continuity, 'break');
        assert.equal(f.outcome, 'break');
        assert.equal(f.grade?.pass, false);
        assert.ok(Math.abs(f.point.displayM - 2985) < 20, String(f.point.displayM));
        const r = await cable(ctx, { trace_ids: [st.id, await idOf(HEALTHY)], expected_length_m: EXP });
        const row = r.summary.rows.find((x) => x.traceId === st.id)!;
        assert.equal(row.status, 'short', JSON.stringify(row).slice(0, 300));
        assert.equal(cablePass(r.grades[st.id]), false);
      });
    }
    it(HEALTHY.name, async () => {
      const st = (await analyzeBytes(ctx, HEALTHY.bytes(), 'ok.sor')).stored;
      assert.ok(!st.trace.events.some((e) => e.flags.includes('end-of-record')));
      const f = await findFault(ctx, { traceId: st.id, expectedLengthM: EXP });
      assert.equal(f.continuity, 'reaches');
      assert.equal(f.grade?.pass, true, f.grade?.summary);
      const r = await cable(ctx, { trace_ids: [st.id, await idOf(BROKEN[1])], expected_length_m: EXP });
      assert.equal(r.summary.rows.find((x) => x.traceId === st.id)!.status, 'reaches-end');
      assert.equal(cablePass(r.grades[st.id]), true);
    });
  });
});
