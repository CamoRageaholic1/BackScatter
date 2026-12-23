/**
 * No end found on the trace (review 2.4.1, finding R3). The rule used to answer reaches at any expected length when the
 * analysis found no end, so a fiber broken at 9 km, shot with an 8 km record whose last samples are constant padding, graded
 * PASS for 20 km. The rule now: reaches needs light the samples show as far as the expected end, whether an end was found,
 * the OTDR marked one, or neither; and an expected end past the last real sample needs the fall at the end of the light on
 * the record. Otherwise cannot tell: not graded, at low confidence, with the next step to shoot a longer range. Constant
 * samples at the end of the record are padding, not light.
 *
 * The shots are the reviewer's own (rv/v3.json, by the same generator, test/no-end-shots.ts): each comes as a pair with the
 * same samples up to the end of the record, one fiber that goes on and one that is broken past it, so no rule can tell them
 * apart. Simulated records written with writeSor, no real files; 1550 nm, no launch cable.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { continuityOf, lightEndOf } from '../src/trace/continuity.js';
import { templateFromCompact } from '../src/agent/deterministic.js';
import { callTool } from '../src/tools/defs.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { writeSor } from '../src/sor/write.js';
import { cable, cablePass, gradeStored } from '../src/tools/workbench.js';
import type { AnalyzedTrace } from '../src/contract.js';
import { BROKEN_PASSED, HEALTHY_NOT_SHOWN, noEndShot, REACHES, type NoEndShot } from './no-end-shots.js';
import { testConfig, testCtx } from './service-doubles.js';

type Quick = { pulseNs: number; dx: number; recM: number; lenM: number; snrDb: number; seed: number; pad?: number; connM: number };
/** One listed connector (0.1 dB, 6 dB over the backscatter), as in the reviewer's shots. */
const shot = (s: Quick): Uint8Array =>
  noEndShot({ pulseNs: s.pulseNs, dx: s.dx, recM: s.recM, len: s.lenM, snr0: s.snrDb, seed: s.seed, pad: s.pad, listed: true, ev: [{ x: s.connM, loss: 0.1, refl: 6 }] });

/** The reviewer's shots: expM is the expected length, lastM the last real sample. */
const SHOTS: Array<{ name: string; s: Quick; expM: number; lastM: number }> = [
  { name: '100 ns, 8 km of light then 40 padding samples, the fiber goes on', s: { pulseNs: 100, dx: 1, recM: 8000, lenM: 20000, snrDb: 16, seed: 5, pad: 40, connM: 4000 }, expM: 20000, lastM: 7999 },
  { name: '100 ns, 8 km of light then 40 padding samples, BROKEN at 9 km', s: { pulseNs: 100, dx: 1, recM: 8000, lenM: 9000, snrDb: 16, seed: 5, pad: 40, connM: 4000 }, expM: 20000, lastM: 7999 },
  ...[5000, 50000].flatMap((expM) => [
    { name: `30 ns, a 240 m lit record, expected ${expM} m, the fiber goes on`, s: { pulseNs: 30, dx: 0.25, recM: 240, lenM: expM, snrDb: 16, seed: 5, connM: 100 }, expM, lastM: 239.75 },
    { name: `30 ns, a 240 m lit record, expected ${expM} m, BROKEN at 260 m`, s: { pulseNs: 30, dx: 0.25, recM: 240, lenM: 260, snrDb: 16, seed: 5, connM: 100 }, expM, lastM: 239.75 },
  ]),
  ...[1, 2, 3, 4].flatMap((seed) => [
    { name: `30 ns, faint light to the end of a 2 km record, seed ${seed}, the fiber goes on`, s: { pulseNs: 30, dx: 0.5, recM: 2000, lenM: 6000, snrDb: 4.5, seed, connM: 1000 }, expM: 6000, lastM: 1999.5 },
    { name: `30 ns, faint light to the end of a 2 km record, seed ${seed}, BROKEN at 2,100 m`, s: { pulseNs: 30, dx: 0.5, recM: 2000, lenM: 2100, snrDb: 4.5, seed, connM: 1000 }, expM: 6000, lastM: 1999.5 },
  ]),
];

const deps = defaultDeps(testConfig({}));
const LONGER = /longer range/;
const VERDICT = /PASS|FAIL|No break found|reaches its expected length|Break:/;

describe('no end found and the expected end past the last sample: cannot tell on every surface (R3)', () => {
  for (const c of SHOTS) {
    it(c.name, async () => {
      const ctx = testCtx({}, deps);
      const { stored } = await analyzeBytes(ctx, shot(c.s), 'noend.sor');
      const t = stored.trace;
      assert.equal(lightEndOf(t), null, 'the shot is here because the analysis finds no end on it');
      assert.equal(continuityOf(t, c.expM), 'cannot_tell');
      assert.ok(t.lastSampleM !== undefined && Math.abs(t.lastSampleM - c.lastM) <= c.s.dx, `last real sample ${t.lastSampleM}`);

      const f = await findFault(ctx, { traceId: stored.id, expectedLengthM: c.expM });
      assert.equal(f.continuity, 'cannot_tell');
      assert.equal(f.reachesExpected, false);
      assert.equal(f.grade, null);
      assert.equal(f.confidence, 'low');
      assert.notEqual(f.outcome, 'break');
      assert.notEqual(f.outcome, 'reaches_expected');
      assert.ok(f.nextSteps.some((x) => LONGER.test(x)), f.nextSteps.join(' | '));

      const r = await callTool('find_fault', { trace_id: stored.id, expected_length_m: c.expM, units: 'm' }, ctx, 'mcp');
      assert.equal(r.ok, true);
      const text = templateFromCompact((r as unknown as { output: { data: Record<string, unknown> } }).output.data);
      assert.doesNotMatch(text, VERDICT);
      assert.match(text, /far end is not confirmed/);
      assert.match(text, LONGER);

      // (the short lit records have no span to grade: that is an error, never a verdict)
      const g = await gradeStored(stored, { expected_length_m: c.expM }).catch((e: Error & { code?: string }) => { assert.equal(e.code, 'span_invalid'); return null; });
      if (g) {
        assert.equal(g.grade.continuity, 'cannot_tell');
        assert.equal(g.grade.pass, false);
        assert.equal(g.grade.notGraded, true);
        assert.match(g.grade.reasons[0], LONGER);
        assert.doesNotMatch(g.grade.reasons[0], /null/);
      }

      const other = (await analyzeBytes(ctx, noEndShot(REACHES[0].s), 'other.sor')).stored;
      const batch = await cable(ctx, { trace_ids: [stored.id, other.id], expected_length_m: c.expM });
      const row = batch.summary.rows.find((x) => x.traceId === stored.id)!;
      assert.equal(row.status, 'unknown');
      assert.ok(row.flags.includes('far-end-not-confirmed'));
      assert.equal(cablePass(batch.grades[stored.id]), null);
      const bg = batch.grades[stored.id];
      assert.ok('reasons' in bg && LONGER.test(bg.reasons.join(' ')), JSON.stringify(bg));
    });
  }
});

describe('no end found, the fall at the far end on the trace: a healthy fiber keeps its PASS', () => {
  for (const c of REACHES) {
    it(`${c.s.pulseNs} ns, ${c.s.mode}, padding ${c.s.pad}, ${c.s.len} m of fiber in a ${c.s.recM} m record, expected ${c.exp} m`, async () => {
      const ctx = testCtx({}, deps);
      const { stored } = await analyzeBytes(ctx, noEndShot(c.s), 'healthy.sor');
      assert.equal(lightEndOf(stored.trace), null, 'the shot is here because the analysis finds no end on it');
      assert.equal(continuityOf(stored.trace, c.exp), 'reaches');
      const g = await gradeStored(stored, { expected_length_m: c.exp });
      assert.equal(g.grade.pass, true, g.grade.reasons.join(' | '));
    });
  }
});

describe("an OTDR end marker past the last real sample is not light: cannot tell (the proof seat's shape 1b)", () => {
  // 50 ns: light to 9,161 m (broken there), or on past the record; the record ends before the marker and the expected end
  const base: NoEndShot = { pulseNs: 50, dx: 0.5, recM: 9600, len: 9161, snr0: 12, seed: 7, mode: 'rect', markerM: 10350, listed: true, ev: [{ x: 4000, loss: 0.1, refl: 6 }] };
  const cases: Array<{ name: string; s: NoEndShot }> = [
    { name: 'broken at 9,161 m, a floor after it', s: base },
    { name: 'broken at 9,560 m, too little record left to show it', s: { ...base, len: 9560 } },
    { name: 'lit to the last sample, padded', s: { ...base, len: 20000, pad: 60 } },
  ];
  for (const c of cases) it(c.name, async () => {
    const ctx = testCtx({}, deps);
    const { stored } = await analyzeBytes(ctx, noEndShot(c.s), 'marker.sor');
    assert.notEqual(continuityOf(stored.trace, 10350), 'reaches');
    const g = await gradeStored(stored, { expected_length_m: 10350 });
    assert.equal(g.grade.pass, false);
    const f = await findFault(ctx, { traceId: stored.id, expectedLengthM: 10350 });
    assert.notEqual(f.grade?.pass, true);
    const r = await callTool('find_fault', { trace_id: stored.id, expected_length_m: 10350, units: 'm' }, ctx, 'mcp');
    const text = templateFromCompact((r as unknown as { output: { data: Record<string, unknown> } }).output.data);
    assert.doesNotMatch(text + f.fault.why + f.warnings.join(' '), /PASS|No break found|reaches (its|the) (expected|far)|NaN|Infinity/);
  });
  const rule = (end: number, expected: number, floorM?: number) => {
    const e = { id: 'sor-1', source: 'sor', index: 1, xM: end, type: 'end', lossDb: null, reflDb: -40, saturated: false, attBeforeDbPerKm: null, flags: [] };
    return continuityOf({ meta: { pulseNs: 50, ior: 1.4682, spacingM: 1, rangeM: 10100, n: 10100, wavelengthNm: 1550 }, events: [e], engineEvents: [], sorEvents: [e], warnings: [], endM: end, lastSampleM: 9999, lightProvenToM: end, lightProvenAtM: end - 5, ...(floorM === undefined ? {} : { endFloor: { endM: end, floorM } }) } as unknown as AnalyzedTrace, expected);
  };
  it('the rule: an expected end past the record never reaches, and one inside it keeps the 2 % / 50 m allowance', () => {
    assert.equal(rule(10350, 10350), 'cannot_tell');
    assert.equal(rule(10050, 10050), 'cannot_tell');
    assert.equal(rule(9900, 9995, 9950), 'reaches');
    // (past it a fall proves nothing either: a splitter near the end of the record falls the same way)
    assert.equal(rule(9900, 10050, 9950), 'cannot_tell');
    assert.equal(rule(9900, 10050), 'cannot_tell');
  });
});

it('fibers broken inside the record, no end found: never reaches, never PASS (65 faint shots)', async () => {
  const ctx = testCtx({}, deps);
  const wrong: string[] = [];
  for (const c of BROKEN_PASSED) {
    const { stored } = await analyzeBytes(ctx, noEndShot(c.s), 'broken.sor');
    const g = await gradeStored(stored, { expected_length_m: c.exp });
    if (g.grade.pass || continuityOf(stored.trace, c.exp) === 'reaches') wrong.push(`${c.exp} (seed ${c.s.seed})`);
  }
  assert.deepEqual(wrong, []);
});

it('healthy fibers whose far end the trace does not show: not graded, never FAIL for it', async () => {
  const ctx = testCtx({}, deps);
  for (const c of HEALTHY_NOT_SHOWN) {
    const { stored } = await analyzeBytes(ctx, noEndShot(c.s), 'faint.sor');
    assert.equal(continuityOf(stored.trace, c.exp), 'cannot_tell');
    const g = await gradeStored(stored, { expected_length_m: c.exp });
    assert.equal(g.grade.notGraded, true, g.grade.reasons.join(' | '));
    assert.match(g.grade.reasons[0], LONGER);
  }
});

describe("the noise floor written as one constant level: those samples are not padding to the fiber's own end (review G1)", () => {
  // (the review seat's shape: clean light, then a floor of one number; the OTDR marks the end where the fiber ends)
  const flat = (s: { pulseNs: number; len: number; dx: number; recM: number; markerM?: number; lit?: boolean }): Uint8Array => {
    let q = 11;
    const r = () => { q = (q * 48271) % 2147483647; return q / 2147483647; }, y: number[] = [];
    for (let i = 0; i < Math.round(s.recM / s.dx); i++) {
      const x = i * s.dx, g = Math.sqrt(-2 * Math.log(r())) * Math.cos(2 * Math.PI * r());
      y.push(i < 5 ? -10 : x < s.len ? -20 - 0.0002 * x + 0.006 * g : -35 - 0.0002 * s.len);
    }
    return writeSor({
      wavelengthNm: 1550, pulseNs: s.pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: s.dx, samplesDb: y, averagingTimeS: 30,
      events: [{ distanceM: Math.round(s.len / 2), spliceLossDb: 0.1, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: false, kind: 'nonreflective' },
        ...(s.markerM === undefined ? [] : [{ distanceM: s.markerM, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' as const }])],
    });
  };
  for (const s of [{ pulseNs: 30, len: 2000, dx: 0.5, recM: 2408, markerM: 2000 }, { pulseNs: 100, len: 8000, dx: 1, recM: 8400, markerM: 8000 }])
    it(`${s.pulseNs} ns, ${s.len} m: PASS at its own length, cannot tell past it`, async () => {
      const { stored } = await analyzeBytes(testCtx({}, deps), flat(s), 'flat.sor');
      assert.equal((await gradeStored(stored, { expected_length_m: s.len })).grade.pass, true);
      const past = await gradeStored(stored, { expected_length_m: s.len + 45 });
      assert.equal(past.grade.pass, false);
      assert.equal(past.grade.notGraded, true);
      assert.match(past.grade.reasons[0], LONGER);
    });
});

describe('the record stops where the fiber does: no fall on it, so an expected end past it is cannot tell', () => {
  it('not graded, and the answer says why and what range to use', async () => {
    // light to the last sample of a 200 m record, the OTDR's end marker on that sample, expected 25 m further on
    const s: NoEndShot = { pulseNs: 50, dx: 0.4, recM: 200, len: 600, snr0: 12, seed: 7, mode: 'rect', markerM: 199.6, listed: true, ev: [{ x: 80, loss: 0.1, refl: 6 }] };
    const ctx = testCtx({}, deps);
    const { stored } = await analyzeBytes(ctx, noEndShot(s), 'edge.sor');
    const g = await gradeStored(stored, { expected_length_m: 225 });
    assert.equal(g.grade.continuity, 'cannot_tell');
    assert.equal(g.grade.notGraded, true, g.grade.reasons.join(' | '));
    assert.match(g.grade.reasons[0], /the light is last seen at .*near the end of the record/);
    assert.match(g.grade.reasons[0], LONGER);
    const f = await findFault(ctx, { traceId: stored.id, expectedLengthM: 225 });
    assert.equal(f.continuity, 'cannot_tell');
    assert.ok(f.nextSteps.some((x) => /1\.5 to 2 times/.test(x)), f.nextSteps.join(' | '));
  });
});

describe('the rule itself, on a trace with no end', () => {
  const t = (over: Partial<AnalyzedTrace>): AnalyzedTrace =>
    ({ meta: { pulseNs: 100, ior: 1.4682, spacingM: 1, rangeM: 8040, n: 8040, wavelengthNm: 1550 }, events: [], engineEvents: [], sorEvents: [], warnings: [], endM: null, lastSampleM: 7999, lightProvenToM: 7998, lightProvenAtM: 7990, ...over }) as unknown as AnalyzedTrace;
  it('the last real sample counts, not the padding after it', () => {
    assert.equal(continuityOf(t({}), 7999), 'reaches');
    // (two samples of slack, for the rounding of a length: a pulse width let records still lit at their end through)
    assert.equal(continuityOf(t({}), 8001), 'reaches');
    assert.equal(continuityOf(t({}), 8002), 'cannot_tell');
    assert.equal(continuityOf(t({}), 8009), 'cannot_tell');
    assert.equal(continuityOf(t({}), 8030), 'cannot_tell');
  });
  it('light proven short of the expected end by more than the allowance is cannot tell, inside it reaches', () => {
    // (2 % of 7,000 m is 140 m)
    assert.equal(continuityOf(t({ lightProvenToM: 6870, lightProvenAtM: 6865 }), 7000), 'reaches');
    assert.equal(continuityOf(t({ lightProvenToM: 6855, lightProvenAtM: 6850 }), 7000), 'cannot_tell');
  });
  it('no proof of light at all is cannot tell, and the last fall in the samples is proof up to it', () => {
    const none = { lightProvenToM: undefined, lightProvenAtM: undefined };
    assert.equal(continuityOf(t(none), 7000), 'cannot_tell');
    assert.equal(continuityOf(t({ ...none, lastLightM: 6990 }), 7000), 'reaches');
    assert.equal(continuityOf(t({ ...none, lastLightM: 6000 }), 7000), 'cannot_tell');
  });
  it('without the last-sample field, the record length bounds it', () => {
    assert.equal(continuityOf(t({ lastSampleM: undefined }), 8100), 'cannot_tell');
  });
});
