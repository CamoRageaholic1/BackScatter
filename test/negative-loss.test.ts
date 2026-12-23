/**
 * A fiber without an amplifier loses light, so a loss of the fiber that reads below zero by more than its noise is no
 * measurement and passes nothing. A gainer in the list explains a step up on a one-way trace. Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { writeSor } from '../src/sor/write.js';
import { analyzeBytes } from '../src/tools/service.js';
import { gradeStored } from '../src/tools/workbench.js';
import { defaultDeps } from '../src/tools/deps.js';
import { testConfig, testCtx } from './service-doubles.js';

/** 100 ns, 1 m: 4 km of fiber with this slope (dB/km, up is negative), a step at 2 km when given, an open end, then the floor. */
function shot(slope: number, step = 0, listed = true, nm = 1550): Uint8Array {
  let s = 11;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const y = Array.from({ length: 9000 }, (_, x) => {
    const g = Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
    return x < 4000 ? -20 - (slope * x) / 1000 - (x >= 2000 ? step : 0) + 0.02 * g : x < 4012 ? -14 : -45 + 1.5 * g;
  });
  return writeSor({ wavelengthNm: nm, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, averagingTimeS: 30,
    events: step && listed ? [{ distanceM: 2000, spliceLossDb: step, reflectanceDb: null, slopeDbPerKm: slope, isEnd: false, kind: 'nonreflective' }] : [] });
}
async function grade(b: Uint8Array, expected?: number) {
  const ctx = testCtx({}, defaultDeps(testConfig({})));
  return (await gradeStored((await analyzeBytes(ctx, b, 'x.sor')).stored, expected ? { expected_length_m: expected } : {})).grade;
}

describe('a loss of the fiber that reads negative', () => {
  it('is no measurement: NOT GRADED with the reason, with and without the length', async () => {
    for (const len of [undefined, 4000]) {
      const g = await grade(shot(-0.4), len);
      assert.deepEqual([g.pass, g.notGraded], [false, true], g.summary);
      assert.match(g.summary, /^NOT GRADED: the loss of the fiber reads negative, which a fiber cannot have\.$/);
      assert.match(g.reasons.join(' '), /shorter pulse or from the other end/);
      assert.ok(g.checks.filter((c) => c.value !== null && c.value < 0).every((c) => c.pass === null), 'a negative reading passes no check');
    }
  });
  it('a break stays a FAIL', async () => assert.match((await grade(shot(-0.4), 9000)).summary, /^FAIL: the fiber ends short/));
  it('a normal fiber passes, and a listed gainer explains a negative span loss', async () => {
    assert.equal((await grade(shot(0.2))).pass, true);
    const g = await grade(shot(0.2, -1.5)), span = g.checks.find((c) => c.name === 'span loss vs budget');
    assert.ok(span!.value! < -0.4, JSON.stringify(span));
    assert.doesNotMatch(g.summary, /reads negative/);
    assert.equal(span!.pass, true);
  });
  it('multimode has no figure for such a joint: graded as before, at 850 and 1300 nm', async () => {
    for (const nm of [850, 1300]) assert.doesNotMatch(JSON.stringify(await grade(shot(-0.4, 0, true, nm))), /reads negative/);
    for (const nm of [1310, 1550, 1625]) assert.match((await grade(shot(-0.4, 0, true, nm))).summary, /reads negative/, String(nm));
  });
  it('a joint to other fiber that no list holds can read as a gain of up to 0.65 dB: still a PASS; the text names it past that', async () => {
    // (4 km at 0.02 dB/km with a step up nobody listed: about -0.4 dB over the span)
    const g = await grade(shot(0.02, -0.5, false)), span = g.checks.find((c) => c.name === 'span loss vs budget');
    assert.ok(span!.value! < -0.2 && span!.pass === true, JSON.stringify(span));
    assert.match((await grade(shot(-0.4))).reasons.join(' '), /a joint to other fiber that scatters more light can also read as a gain/);
  });
});
