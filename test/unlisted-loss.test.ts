/**
 * A drop in the samples that no event explains gives no PASS and says so (src/trace/unlisted-loss.ts): the span's loss spreads
 * it over the length, where a long fiber hides it. A wiggle of the noise, a steeper fiber and a listed event are none.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { grade } from '../src/span/grade.js';
import { DEFAULT_PROFILE_ID, resolveProfile } from '../src/span/profiles.js';
import { defineSpan } from '../src/span/span.js';
import { parseSor } from '../src/sor/parse.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { unlistedLoss } from '../src/trace/unlisted-loss.js';

const N = 5000, DX = 4;
function samples(dropDb: number, noise: number, seed: number, slope: (x: number) => number = () => 0.2): Float64Array {
  let s = seed, y = -20;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  return Float64Array.from({ length: N }, (_, i) => {
    y -= (slope(i * DX) * DX) / 1000;
    return y - (i * DX >= 12000 ? dropDb : 0) + noise * Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  });
}
const read = (trace: Float64Array, events: number[] = []) => unlistedLoss({ trace, n: N, dx: DX, x0M: 0, pulseWidthM: 102.1, maxDbKm: 1, nominalDbKm: 0.2 }, [0, ...events].map((xM) => ({ xM, reflective: true })), 900, 19500);

describe('a loss no event explains', () => {
  for (const [db, noise] of [[3, 1], [1, 0.1], [0.6, 0.05]] as const) for (const seed of [1, 2, 3]) it(`${db} dB in ${noise} dB of noise, seed ${seed}: found, in its place`, () => {
    const u = read(samples(db, noise, seed));
    assert.ok(u, 'found');
    assert.ok(Math.abs(u.lossDb - db) < 0.15 * db + 0.05, `${u.lossDb}`);
    assert.ok(Math.abs(u.xM - 12000) < 500, `${u.xM}`);
  });
  it('none: no drop, one under the limit, a fiber that turns steeper, and a drop an event is listed at', () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      assert.equal(read(samples(0, 1, seed)), null);
      assert.equal(read(samples(0.2, 0.05, seed)), null);
      assert.equal(read(samples(0, 0.05, seed, (x) => (x > 12000 ? 0.35 : 0.2))), null);
      assert.equal(read(samples(3, 0.1, seed), [12000]), null);
    }
  });
  it('1 dB, 5 pulse widths past a small splice: found; past a reflection that close the recovery hides it', () => {
    const s = { trace: samples(1, 0.05, 1), n: N, dx: DX, x0M: 0, pulseWidthM: 102.1, maxDbKm: 1, nominalDbKm: 0.2 }, near = (reflective: boolean) => unlistedLoss(s, [{ xM: 11490, reflective }], 900, 19500);
    assert.ok(Math.abs(near(false)!.lossDb - 1) < 0.2);
    assert.equal(near(true), null);
  });
  it('a splice 4 pulse widths before the end: found when the end is a reflection, which starts sharply', () => {
    for (const seed of [1, 2, 3]) {
      const s = { trace: samples(1.5, 0.02, seed), n: N, dx: DX, x0M: 0, pulseWidthM: 102.1, maxDbKm: 1, nominalDbKm: 0.2 }, end = 12000 + 4 * 102.1;
      const u = unlistedLoss(s, [{ xM: 0, reflective: true }], 900, end, true);
      assert.ok(u && Math.abs(u.lossDb - 1.5) < 0.2 && Math.abs(u.xM - 12000) < 250, JSON.stringify(u));
      assert.equal(unlistedLoss({ ...s, trace: samples(0, 0.02, seed) }, [{ xM: 0, reflective: true }], 900, end, true), null);
    }
  });
  it('the public files: none, their noise wanders and does not drop', () => {
    const dir = new URL('./fixtures/sor/', import.meta.url);
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.sor'))) assert.equal(analyzeTrace(parseSor(readFileSync(new URL(f, dir)))).unlistedLoss, undefined, f);
  });
  it('the grade: a passing fiber is NOT GRADED and says where; a failing one stays FAIL', () => {
    const sor = parseSor(readFileSync(new URL('./fixtures/sor/example4-exfo-ftb4ftbx730c-mfdgainer-1550nm.sor', import.meta.url)));
    const t = analyzeTrace(sor), span = defineSpan(t, { sor }), p = resolveProfile(DEFAULT_PROFILE_ID);
    const mid = (span.start.xM + span.end.xM) / 2, before = grade(t, span, p, 1550, {});
    const after = grade({ ...t, unlistedLoss: { xM: mid, lossDb: 1.2, seDb: 0.05 } }, span, p, 1550, {});
    assert.equal(after.pass, false);
    const words = [after.summary, ...after.reasons, ...after.notes].join(' ');
    assert.match(words, /loss of about 1\.2 dB at .* is not in the event list/);
    if (before.pass) { assert.equal(after.notGraded, true); assert.match(after.summary, /^NOT GRADED/); } else assert.equal(after.notGraded, before.notGraded);
  });
});
