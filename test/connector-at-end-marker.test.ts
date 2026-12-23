/**
 * A bad connector under the OTDR's end marker (2.4.1). An open fiber end has no light after it: where the samples show the
 * reflection and light going on past it, the event is a connector on the fiber and is graded, so a bad one is a FAIL that
 * names it. It was left out of the grade (NOT GRADED without a word on lit records) or taken as the far end (PASS).
 * Simulated records only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fiberFile, gradeTrace } from '../src/tools/workbench.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes, getStored } from '../src/tools/service.js';
import { defaultDeps } from '../src/tools/deps.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { continuityOf, lightEndOf } from '../src/trace/continuity.js';
import { testConfig, testCtx } from './service-doubles.js';

const ctx = testCtx({}, defaultDeps(testConfig({})));
const CX = 5000, REC = 12000;

/** 100 ns, 0.2 dB/km. A reflection of refl dB with `loss` dB at 5,000 m under the OTDR's end marker; the light then goes on to lightTo. */
async function shot(refl: number, loss: number, lightTo: number, sd = 0.02, seed = 7): Promise<string> {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const W = 10.21, up = (refl + 81.9 - 20) / 2;
  const y = Array.from({ length: REC }, (_, x) => {
    if (x < 5) return -10;
    const fiber = -20 - 0.0002 * x - (x > CX ? loss : 0);
    const level = x < lightTo ? fiber : -36;
    const u = x - CX;
    const bump = u >= 0 && u < W ? -20 - 0.0002 * CX + up : u >= W ? -20 - 0.0002 * CX + up - (8 * (u - W)) / W : -99;
    return Math.max(level, bump) + (x < lightTo ? sd : 0.8) * g();
  });
  const events = [{ distanceM: CX, spliceLossDb: 0, reflectanceDb: refl, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' as const }];
  return (await analyzeBytes(ctx, writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, events, averagingTimeS: 30 }), 'c.sor')).stored.id;
}
const failsAt = (g: Awaited<ReturnType<typeof gradeTrace>>['grade']) => g.events.flatMap((e) => e.checks).filter((c) => c.pass === false).map((c) => `${c.name} at ${Math.round(c.xM ?? -1)}`);

for (const [what, lightTo] of [['lit to the end of the record', REC * 2], ['the real end seen at 9,000 m', 9000]] as const) {
  describe(`a connector under the end marker, ${what}`, () => {
    for (const exp of [undefined, CX, 9000]) for (const loss of [0.1, 1.5, 7.2]) {
      it(`-20 dB, ${loss} dB of loss, ${exp ? `expected ${exp} m` : 'no expected length'}: FAIL, and it is named`, async () => {
        const id = await shot(-20, loss, lightTo);
        const { grade } = await gradeTrace(ctx, id, exp ? { expected_length_m: exp } : {});
        assert.equal(grade.pass, false, grade.summary);
        assert.ok(!grade.notGraded, grade.summary);
        assert.ok(failsAt(grade).some((x) => /^reflectance at (499|500)\d$/.test(x)), failsAt(grade).join() || 'nothing fails');
        const f = await findFault(ctx, { traceId: id, ...(exp ? { expectedLengthM: exp } : {}) });
        assert.notEqual(f.grade?.pass, true, 'find_fault says PASS');
      });
    }
    it('-45 dB: no reflectance failure', async () => {
      const { grade } = await gradeTrace(ctx, await shot(-45, 0.1, lightTo), {});
      assert.deepEqual(failsAt(grade), []);
    });
  });
}

describe('the far end itself is still no connector', () => {
  for (const sd of [0.02, 0.2]) for (const seed of [1, 2, 3]) {
    it(`an open end at the marker with only noise past it (noise ${sd} dB, seed ${seed})`, async () => {
      const id = await shot(-14.7, 0, CX, sd, seed);
      for (const a of [{}, { expected_length_m: CX }]) {
        const { grade } = await gradeTrace(ctx, id, a);
        assert.deepEqual(failsAt(grade), []);
        assert.equal(grade.pass, true, grade.summary);
      }
    });
  }
});

describe('a fiber that reaches only by the allowance for records says how far short it ends', () => {
  it('40 m short of 5,040 m: in the grade and in the report', async () => {
    const id = await shot(-14.7, 0, CX);
    const { grade } = await gradeTrace(ctx, id, { expected_length_m: CX + 40 });
    assert.equal(grade.continuity, 'reaches');
    assert.match(grade.notes.join(' '), /The light ends at (4,99|5,00)\d\.\d m, (39|4\d)\.\d m short of the expected length \(5,040\.0 m\): inside the 100\.8 m allowed/);
    const pdf = await fiberFile(ctx, id, 'pdf', { expected_length_m: CX + 40 });
    assert.ok(pdf.bytes.length > 1000);
  });
  it('within the +/-: nothing to say', async () => {
    const { grade } = await gradeTrace(ctx, await shot(-14.7, 0, CX), { expected_length_m: CX + 5 });
    assert.doesNotMatch(grade.notes.join(' '), /short of the expected length/);
  });
});

/**
 * The example files of real instruments. Their receivers recover over hundreds of meters after an open end, falling 3 dB/km and
 * more, which the simulated shots here do not do: that is no light past the end.
 */
describe('real instrument files: the open end is the end', () => {
  for (const f of ['example1-noyes-ofl280', 'example1-noyes-ofl280-fastreporter-save', 'example2-exfo-maxtester730c', 'example3-anritsu-accessmastermt9085',
    'example4-exfo-ftb4ftbx730c-mfdgainer-1310nm', 'example4-exfo-ftb4ftbx730c-mfdgainer-1550nm', 'example5-exfo-rtu2ftbx735c-sm7r-ea-hrd', 'demo_ab']) {
    it(f, () => {
      const t = analyzeTrace(parseSor(readFileSync(new URL(`./fixtures/sor/${f}.sor`, import.meta.url)))), end = lightEndOf(t)!;
      assert.ok(end, 'no end');
      for (const e of t.events) if (Math.abs(e.xM - end.xM) < 20) assert.ok(!e.flags.includes('light-seen-past'), `${e.id} at ${e.xM} m: taken for a connector`);
      const near = Math.max(50, 0.02 * end.xM, (4 * t.meta.pulseNs) / 10);
      assert.ok(t.lastLightM === undefined || t.lastLightM < end.xM + 20, `the last fall claims light to ${t.lastLightM} m, the end is at ${end.xM} m`);
      for (const m of [1.3, 1.6, 2, 3, 5, 8, 12]) assert.notEqual(continuityOf(t, end.xM + m * near), 'reaches', `reaches ${m * near} m past the end`);
    });
  }
});
