/**
 * Where the OTDR lists no attenuation, this code draws its own line through a section. Right behind the port or a reflection
 * the trace can still be falling from it: that fall failed good short fibers. The line is read from both starts, past the short
 * and past the long dead zone. Over the limit from both is a FAIL; from the near start only it can be the instrument or a real
 * loss there, which one shot cannot tell: NOT GRADED, never a PASS.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrace } from '../src/trace/analyze.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { defineSpan } from '../src/span/span.js';
import { grade } from '../src/span/grade.js';
import { DEFAULT_PROFILE_ID, resolveProfile } from '../src/span/profiles.js';

const p10 = (x: number) => 10 ** (x / 5), W = 10.21, dx = 2.5, NEAR = /only with the first 7\d\.\d m after the (OTDR port|reflection)/;

/** 1310 nm, 100 ns: `att` dB/km, a step of `stepDb` at `stepM` past the start of the fiber; the reflection there falls 0.4 dB a meter, and has joined the fiber by about 70 m, as the public 100 ns file does */
function shot(o: { lengthM: number; att?: number; stepM?: number; stepDb?: number; cableM?: number; listed?: number }) {
  const cable = o.cableM ?? 0, att = o.att ?? 0.34, end = cable + o.lengthM;
  let s = 7; const noise = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
  const fiber = (x: number) => -20 - (0.34 * Math.min(x, cable) + att * Math.max(0, x - cable)) / 1000 - (o.stepDb && x > cable + o.stepM! ? o.stepDb : 0);
  const falls = (u: number) => (u < 0 ? -80 : -6 - 0.4 * Math.max(0, u - W));
  const samplesDb = Array.from({ length: Math.floor((end + 1500) / dx) }, (_, i) => {
    const x = i * dx, open = x < end ? -80 : fiber(end) + 8 - 3 * Math.max(0, x - end - W);
    return 5 * Math.log10(p10(falls(x)) + (cable ? p10(falls(x - cable) - 0.34 * cable / 1000) : 0) + (x < end ? p10(fiber(x)) : 0) + p10(Math.max(open, -80)) + p10(-38) * (1 + 0.4 * noise()));
  });
  const events = [
    ...(cable ? [{ distanceM: cable, spliceLossDb: 0.1, reflectanceDb: -45, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' }] : []),
    { distanceM: end, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: o.listed ?? 0, isEnd: true, kind: 'reflective' }];
  const sor = parseSor(writeSor({ wavelengthNm: 1310, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -79, spacingM: dx, samplesDb, averagingTimeS: 30, events } as never));
  const t = analyzeTrace(sor, { keepResult: true }), span = defineSpan(t, { sor, ...(cable ? { launchEnd: cable } : {}) });
  const g = grade(t, span, resolveProfile(DEFAULT_PROFILE_ID), 1310), att1 = g.checks.filter((c) => c.name === 'section attenuation').at(-1)!, avg = g.checks.find((c) => c.name === 'span attenuation')!;
  return { g, att: att1, avg, verdict: g.notGraded ? 'NOT GRADED' : g.pass ? 'PASS' : 'FAIL' };
}

for (const [where, cableM] of [['the port', 0], ['a reflection', 1000]] as const) {
  test(`the fall behind ${where} fails no good fiber, and the reason says how far it reaches`, () => {
    const r = shot({ lengthM: 700, cableM });
    assert.ok(r.att.value! > 0.4, 'the near start reads over the limit, or this tests nothing');
    assert.equal(r.verdict, 'NOT GRADED', JSON.stringify(r.g.reasons));
    assert.equal(r.att.pass, null); assert.equal(r.avg.pass, null);
    assert.match(r.att.why, NEAR); assert.match(r.avg.why, NEAR);
  });
  test(`a real loss right behind ${where} never reads PASS`, () => {
    const r = shot({ lengthM: 700, cableM, stepM: 40, stepDb: 1 });
    assert.ok(r.att.value! > 0.4); assert.notEqual(r.verdict, 'PASS', JSON.stringify(r.g.reasons));
  });
  test(`a fiber over the limit all along still fails behind ${where}`, () => {
    const r = shot({ lengthM: 700, cableM, att: 0.7 });
    assert.equal(r.verdict, 'FAIL'); assert.equal(r.att.pass, false);
  });
}

test('without a launch cable the note says how much of the fiber the port hides', () => {
  assert.ok(shot({ lengthM: 3000 }).g.notes.some((n) => /a loss in the first 7\d\.\d m of the fiber can go unseen/.test(n)));
  assert.ok(!shot({ lengthM: 3000, cableM: 1000 }).g.notes.some((n) => n.includes('can go unseen')));
});
