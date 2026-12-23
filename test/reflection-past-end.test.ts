/**
 * A reflection past the place taken for the end that is no echo: light got past it, so with no expected length that place is
 * no end to grade up to (review UR1: a bad connector taken for the end read PASS). A strong reflector at a healthy fiber's
 * end (about -1 dB, as PON test reflectors) and noise cut off below zero are no such reflection. Simulated traces only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { gradeStored } from '../src/tools/workbench.js';
import { unlistedReflection } from '../src/trace/unlisted-reflection.js';
import { testConfig, testCtx } from './service-doubles.js';

const DX = 0.25, W = 1.021;
/** Noise cut off at the floor with single and paired high samples in it, and reflections of a height at a place. */
const noise = (bumps: [number, number][]) => {
  let a = 7; const rnd = () => (a = (a * 16807) % 2147483647) / 2147483647;
  const y = Float64Array.from({ length: 6000 }, () => { const v = rnd() + rnd() - 1; return v <= 0 ? -40 : Math.max(-40, -33 + 5 * Math.log10(v)); });
  for (const [at, h] of bumps) for (let i = Math.round(at / DX); i * DX < at + 2 * W; i++) y[i] = -40 + h;
  return y;
};
const past = (trace: Float64Array, isEcho = () => false) =>
  unlistedReflection({ trace, n: 6000, dx: DX, x0M: 0, pulseWidthM: W, maxDbKm: 1, nominalDbKm: 0.2 }, [{ xM: 0, reflDb: -20, saturated: false }], 300, Infinity, (h) => h - 60, 1, isEcho, true);

describe('a reflection past the place taken for the end', () => {
  it('is found over noise; the noise itself is none, and an echo position explains one of any height', () => {
    const r = past(noise([[900, 25]]));
    assert.ok(r && Math.abs(r.xM - 900) <= W, JSON.stringify(r));
    assert.equal(past(noise([])), null);
    assert.equal(past(noise([[900, 25]]), () => true), null);
  });
  it('the grade: without a length NOT GRADED with its place; with the length, or an echo of a strong end reflector, as before', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    // (frontRefl: the engine's own setting, a strong port: the end's echo off it stands at twice the length)
    const stored = async (end: number, pulseNs: number) => (await analyzeBytes(ctx, simShot({ elements: [{ t: 'fiber', len: 700 }, { t: 'connector', loss: 0.2, refl: -40 }, { t: 'fiber', len: 1300 }, { t: 'end', refl: end }] }, { lambda: 1550, pulseNs, seed: 1, rangeM: 4800, ...{ frontRefl: -20 } }).bytes, 'r.sor')).stored;
    for (const [end, pulseNs] of [[-1, 30], [-1, 100], [-14.7, 30]]) {
      const st = await stored(end, pulseNs), g = (await gradeStored(st, {})).grade;
      assert.equal(st.trace.reflectionPastEndM, undefined, `end ${end} dB, ${pulseNs} ns`);
      assert.equal(g.pass, true, g.summary);
    }
    const st = await stored(-14.7, 30), t = { ...st, trace: { ...st.trace, reflectionPastEndM: 3000 } };
    const g = (await gradeStored(t, {})).grade;
    assert.deepEqual([g.pass, g.notGraded, g.summary], [false, true, 'NOT GRADED: the trace does not show where the fiber ends.']);
    assert.match(g.reasons[0], /^The trace shows a reflection at 2,300\.0 m past the end of the launch cable, past the place taken for the end of the fiber: light gets past it/);
    const whole = (await gradeStored(st, { expected_length_m: 1300 })).grade.summary;
    assert.equal((await gradeStored(t, { expected_length_m: 1300 })).grade.summary, whole);
  });
});
