/**
 * A reflection the samples show and no event stands for gives no PASS and says where it is (src/trace/unlisted-reflection.ts,
 * review UR1): a -25 dB connector 20 dB over quiet fiber read PASS when the file had no event table. Simulated traces only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { simShot } from '../src/multi/sim.js';
import { grade } from '../src/span/grade.js';
import { DEFAULT_PROFILE_ID, resolveProfile } from '../src/span/profiles.js';
import { defineSpan } from '../src/span/span.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { unlistedReflection } from '../src/trace/unlisted-reflection.js';
import { testConfig, testCtx } from './service-doubles.js';

const DX = 0.25, N = 6000, W = 1.021, FLOOR = -40;
/** 1,500 m of fiber at 10 ns with quiet noise, and bumps of a height at a place, each a pulse wide with a short fall. */
const samples = (bumps: [number, number][], noise = 0.02, gainAt?: number) => {
  let a = 7; const rnd = () => ((a = (a * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
  return Float64Array.from({ length: N }, (_, i) => {
    const x = i * DX, fiber = -20 - 0.0002 * x + (gainAt !== undefined && x >= gainAt ? 5 : 0);
    let y = fiber + noise * rnd();
    for (const [at, h] of bumps) if (x >= at && x < at + 3 * W) y = Math.max(y, fiber + (x < at + W ? h : h * Math.exp(-(x - at - W) / (0.4 * W))));
    return Math.max(FLOOR, y);
  });
};
const reflOf = (h: number) => -81.9 + 10 + 10 * Math.log10(Math.pow(10, h / 5) - 1);
const find = (trace: Float64Array, events: number[] = [], isEcho = () => false, front = -14.7, sat = false) =>
  unlistedReflection({ trace, n: N, dx: DX, x0M: 0, pulseWidthM: W, maxDbKm: 1, nominalDbKm: 0.2 }, [0, ...events].map((xM) => ({ xM, reflDb: xM ? -20 : front, saturated: sat })), 50, 1490, reflOf, 1, isEcho);

describe('a reflection no event stands for', () => {
  it('is found at its place with its size, the strongest one', () => {
    const r = find(samples([[400, 16], [1050, 23]]));
    assert.ok(r && Math.abs(r.xM - 1050) <= W && Math.abs(r.reflDb - reflOf(23)) < 0.5, JSON.stringify(r));
  });
  it('none: a listed one, noise, one noisy sample, a gain that stays up', () => {
    assert.equal(find(samples([[1050, 23]]), [1050]), null);
    assert.equal(find(samples([])), null);
    assert.equal(find(samples([], 3)), null);
    const spike = samples([]); spike[4200] = 0;
    assert.equal(find(spike), null);
    assert.equal(find(samples([], 0.02, 700)), null);
  });
  it('an echo position explains a weak one only: no echo is stronger than the reflections it comes from', () => {
    assert.equal(find(samples([[1050, 11]]), [], () => true), null);
    assert.ok(find(samples([[1050, 11]])));
    assert.ok(find(samples([[1050, 23]]), [], () => true));
    // (a -1 dB reflector, or one too strong to read: its echo can be this strong)
    assert.equal(find(samples([[1050, 23]]), [], () => true, -1), null);
    assert.equal(find(samples([[1050, 23]]), [], () => true, -40, true), null);
  });
  it('the grade: a passing fiber is NOT GRADED and names it; under the limit it passes; a FAIL stays; an event by hand stands for it', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const st = (await analyzeBytes(ctx, simShot({ elements: [{ t: 'fiber', len: 5000 }, { t: 'end', refl: -45 }] }, { lambda: 1550, pulseNs: 100, seed: 4 }).bytes, 'r.sor')).stored;
    const t = st.trace, p = resolveProfile(DEFAULT_PROFILE_ID), g = (x: typeof t) => grade(x, defineSpan(x, { sor: st.sor }), p, 1550, {});
    assert.equal(g(t).pass, true, g(t).summary);
    const at = (reflDb: number, events = t.events) => g({ ...t, events, unlistedReflection: { xM: 3000, reflDb } });
    assert.equal(at(-25).summary, 'NOT GRADED: a reflection of about -25.0 dB at 3,000.0 m is not in the event list.');
    assert.match(at(-25).reasons[0], /over the -35\.0 dB UPC connector limit.*add the event by hand/);
    assert.equal(at(-40).pass, true);
    const by = (source: 'manual' | 'sor', lossDb: number, xM: number) => [...t.events, { ...t.events[t.events.length - 1], id: 'm-1', source, xM, type: 'nonreflective' as const, lossDb, reflDb: null, flags: [] }].sort((a, b) => a.xM - b.xM);
    assert.match(at(-25, by('sor', 2, 2000)).summary, /^FAIL/);
    assert.equal(at(-25, by('manual', 0.1, 3000)).pass, true);
    const loss = (events: typeof t.events) => g({ ...t, events, unlistedLoss: { xM: 3000, lossDb: 1.2, seDb: 0.05 } });
    assert.equal(loss(t.events).notGraded, true);
    assert.match(loss(by('manual', 1.2, 3000)).summary, /^FAIL.*splice loss/);
  });
});
