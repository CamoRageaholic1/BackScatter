/**
 * Records hardly longer than the fiber (2.4.1): the noise floor is read back from the end of the record, and an end the
 * samples speak against is cannot tell, never a break. Simulated records only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyzeTrace } from '../src/trace/analyze.js';
import { continuityOf, darkBreak, lightEndOf } from '../src/trace/continuity.js';
import { applyLabels } from '../src/trace/labels.js';
import { DARK_BREAK_WARNING } from '../src/tools/finding.js';
import { endDoubtAt, loneSpikePast } from '../src/trace/end-doubt.js';
import { lastRunFloor, shownFlat } from '../src/trace/last-run-floor.js';
import { grade } from '../src/span/grade.js';
import { DEFAULT_PROFILE_ID, resolveProfile } from '../src/span/profiles.js';
import { defineSpan } from '../src/span/span.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { templateAnswer } from '../src/agent/deterministic.js';
import type { AnalyzedTrace } from '../src/contract.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes, getStored } from '../src/tools/service.js';
import { gradeStored } from '../src/tools/workbench.js';
import { testConfig, testCtx } from './service-doubles.js';

const ctx = testCtx({}, defaultDeps(testConfig({})));
/** The deterministic answer; endDoubt, when given, stands in for the end the analysis placed. */
async function askDeterministic(bytes: Uint8Array, expectedLengthM: number, doubt?: NonNullable<AnalyzedTrace['endDoubt']>) {
  let stored = await getStored(ctx, (await analyzeBytes(ctx, bytes, 'short.sor')).stored.id);
  if (doubt) {
    const end = { id: 'eng-9', source: 'engine' as const, index: 9, xM: doubt.endM, type: 'end' as const, lossDb: null, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: ['engine-only'] };
    const { endFloor: _f, endTail: _t, ...t } = stored.trace;
    stored = { ...stored, trace: { ...t, events: [...t.events.filter((e) => e.type !== 'end'), end], endM: doubt.endM, endDoubt: doubt } };
  }
  const f = await findFault(ctx, { traceId: stored.id, expectedLengthM, stored });
  return { outcome: f.outcome, continuity: f.continuity, confidence: f.confidence, warnings: f.warnings, nextSteps: f.nextSteps, text: templateAnswer(f) };
}

function gauss(seed: number): () => number {
  let s = seed;
  const u = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  return () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
}
/** 1 us, 4 m samples, 0.2 dB/km from -20 dB, rectified noise at floorDb; light multiplies the backscatter at x (0: none). */
function shot(o: { fiberM: number; recordM: number; floorDb?: number; seed?: number; refl?: number; loss?: (x: number) => number; pad?: number }): Uint8Array {
  const dx = 4, g = gauss(o.seed ?? 5), floor = 10 ** ((o.floorDb ?? -38) / 5), n = Math.round(o.recordM / dx), y: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = i * dx, light = x < o.fiberM ? 10 ** ((-20 - 0.0002 * x - (o.loss?.(x) ?? 0)) / 5) : 0;
    const refl = o.refl && x >= o.fiberM && x < o.fiberM + 100 ? 10 ** ((-20 - 0.0002 * o.fiberM + o.refl) / 5) : 0;
    y.push(i < 3 ? -10 : 5 * Math.log10(Math.max(1e-12, Math.abs(light + refl + floor * g()))));
  }
  for (let i = 0; i < (o.pad ?? 0); i++) y.push(-60);
  return writeSor({ wavelengthNm: 1550, pulseNs: 1000, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: dx, samplesDb: y, averagingTimeS: 30, events: [] });
}
const read = (b: Uint8Array) => analyzeTrace(parseSor(b));
const endOf = (t: ReturnType<typeof read>) => t.events.find((e) => e.type === 'end') ?? null;

describe('the floor of a record hardly longer than the fiber', () => {
  for (const over of [1.02, 1.05, 1.1, 1.3]) for (const seed of [5, 6, 7]) {
    it(`healthy 40 km, record ${over} times as long, seed ${seed}: never a break`, () => {
      const t = read(shot({ fiberM: 40000, recordM: 40000 * over, seed, refl: 8 }));
      assert.notEqual(continuityOf(t, 40000), 'break', JSON.stringify(endOf(t)));
    });
    it(`broken at 40 of 60 km, record ${over} times the break, seed ${seed}: never reaches, and no break stated short of it`, () => {
      const t = read(shot({ fiberM: 40000, recordM: 40000 * over, seed, refl: 8 })), c = continuityOf(t, 60000), e = endOf(t);
      assert.notEqual(c, 'reaches');
      if (c === 'break') assert.ok(Math.abs(e!.xM - 40000) < 500, JSON.stringify(e));
    });
  }
  it('the last run is read only under a fall from light, and only when it is noise', () => {
    const g = gauss(9), dx = 4, mk = (f: (x: number) => number, noise: (x: number) => number) => Float32Array.from({ length: 5000 }, (_, i) => f(i * dx) + noise(i * dx) * g());
    const end = 19600, light = (x: number) => (x < end ? -20 - 0.0002 * x : -40);
    assert.equal(lastRunFloor(mk(light, (x) => (x < end ? 0.05 : 1.5)), 25, 0, dx, null, -24)?.lastRun, true);
    // (a smooth last run is light or a tail)
    assert.equal(lastRunFloor(mk(light, () => 0.05), 25, 0, dx, null, -24), null);
    // (one noise floor stepping down to another: the stretch before the fall is flat)
    assert.equal(lastRunFloor(mk((x) => (x < 8000 ? -20 : x < end ? -30 : -40), (x) => (x < end ? 0.3 : 1.5)), 25, 0, dx, null, -30), null);
    // (a dip at the end of a noisy floor, as past the receiver tail of a vendor sample file: the stretch before it is noise)
    assert.equal(lastRunFloor(mk((x) => (x < end ? -32 - 0.0005 * x : -46), () => 1.8), 25, 0, dx, null, -38), null);
    // (the usual estimate already there: it stands)
    assert.equal(lastRunFloor(mk(light, (x) => (x < end ? 0.05 : 1.5)), 25, 0, dx, null, -39.9), null);
  });
  it('padding is no floor: a lit record with constant samples after it is never a break or reaching', () => {
    const t = read(shot({ fiberM: 90000, recordM: 30000, floorDb: -45, pad: 200 }));
    assert.equal(continuityOf(t, 60000), 'cannot_tell', JSON.stringify(endOf(t)));
  });
  it('a record that stops before the expected end never reaches on a floor read off its last samples', () => {
    const t = read(shot({ fiberM: 40000, recordM: 40400, refl: 8 }));
    assert.equal(continuityOf({ ...t, floorFromLastRun: true }, 40700), 'cannot_tell');
  });
});

describe('what the samples say against an end', () => {
  const dx = 4, W = 100, n = 5000;
  const s = (f: (x: number) => number, noise = 0.05) => { const g = gauss(3); return { trace: Float32Array.from({ length: n }, (_, i) => f(i * dx) + noise * g()), n, dx, x0M: 0, pulseWidthM: W, maxDbKm: 0.5, nominalDbKm: 0.2 }; };
  const fiber = (x: number) => -20 - 0.0002 * x;
  it('a real break has no doubt: a fall to a flat floor', () => assert.equal(endDoubtAt(s((x) => (x < 10000 ? fiber(x) : -40)), 10000, true), null));
  it('the record stops at the end', () => assert.equal(endDoubtAt(s(fiber), (n - 1) * dx - 50, true), 'record-stops-at-end'));
  it('the OTDR marks its end over constant samples: a clipped floor, no doubt', () => assert.equal(endDoubtAt(s(fiber), (n - 1) * dx - 50, true, true), null));
  it('no fall at the end', () => assert.equal(endDoubtAt(s(fiber), 10000, true), 'no-fall-at-end'));
  it('the trace falls again further on', () => assert.equal(endDoubtAt(s((x) => (x < 5000 ? fiber(x) : x < 15000 ? fiber(x) - 6 : -40)), 5000, true), 'falls-again-past-end'));
  it('a floor that steps down past a real break leaves the break', () => assert.equal(endDoubtAt(s((x) => (x < 10000 ? fiber(x) : x < 15000 ? -35 : -38)), 10000, true), null));
  it('the trace goes on as fiber past a drop', () => assert.equal(endDoubtAt(s((x) => (x < 5000 ? fiber(x) : fiber(x) - 6)), 5000, true), 'fiber-goes-on-past-end'));
  it('a lone spike past a dark end is found, a flat floor has none', () => {
    const at = loneSpikePast(s((x) => (x < 5000 ? fiber(x) : x >= 15000 && x < 15100 ? -25 : -40)), 5000);
    assert.ok(at !== null && Math.abs(at - 15050) <= W, String(at));
    assert.equal(loneSpikePast(s((x) => (x < 5000 ? fiber(x) : -40)), 5000), null);
  });
  it('flat is shown, not assumed', () => {
    assert.equal(shownFlat(s(() => -30).trace, 0, 1000, dx), true);
    assert.equal(shownFlat(s(fiber).trace, 0, 1000, dx), false);
    assert.equal(shownFlat(s(() => -30, 3).trace, 0, 40, dx), false);
  });
});

describe('the answer', () => {
  it('a break on a record shorter than the expected length says the range may be too short', async () => {
    const a = await askDeterministic(shot({ fiberM: 20000, recordM: 30000, refl: 8 }), 60000);
    assert.equal(a.outcome, 'break', a.text);
    assert.match(a.text, /range may simply be too short/);
    assert.ok(a.nextSteps.some((x) => /longer range/.test(x)), a.nextSteps.join('\n'));
  });
  it('a break on a record longer than the expected length does not', async () => {
    const a = await askDeterministic(shot({ fiberM: 20000, recordM: 40000, refl: 8 }), 30000);
    assert.equal(a.outcome, 'break', a.text);
    assert.doesNotMatch(a.text + a.nextSteps.join(' '), /too short/);
  });
  it('an end in doubt: cannot tell, low confidence, no verdict, and the reason', async () => {
    // a splitter's drop with light going on past it to a record that ends lit
    const a = await askDeterministic(shot({ fiberM: 90000, recordM: 30000, floorDb: -48, loss: (x) => (x > 15000 ? 7 : 0) }), 60000, { endM: 15000, why: 'fiber-goes-on-past-end' });
    assert.equal(a.continuity, 'cannot_tell', a.text);
    assert.equal(a.confidence, 'low');
    assert.doesNotMatch(a.text, /^Break/);
    assert.ok(a.warnings.some((w) => /still falls as fiber does: this trace is not proof of a break/.test(w)), a.warnings.join('\n'));
  });
});

describe('a break with no reflection of its own: a break, or a splitter whose branches are too weak to see', () => {
  const dark = (seed: number) => shot({ fiberM: 20000, recordM: 60000, seed });
  it('stays a break, at low confidence, and says so; a reflective one does not', async () => {
    const a = await askDeterministic(dark(5), 40000);
    assert.equal(a.outcome, 'break', a.text);
    assert.equal(a.confidence, 'low');
    assert.ok(a.warnings.includes(DARK_BREAK_WARNING), a.warnings.join('\n'));
    assert.ok(a.text.includes(DARK_BREAK_WARNING), a.text);
    const r = await askDeterministic(shot({ fiberM: 20000, recordM: 60000, refl: 14 }), 40000);
    assert.equal(r.outcome, 'break', r.text);
    assert.ok(!r.warnings.includes(DARK_BREAK_WARNING), r.warnings.join('\n'));
  });
  it('a reflection a splitter can have (-40 dB) counts as none, a stronger one does not', () => {
    const t = read(dark(5)), e = lightEndOf(t)!;
    const at = (reflDb: number | null, flags: string[] = []) => darkBreak({ ...t, events: t.events.map((x) => (x === e ? { ...e, reflDb, flags } : x)) }, { ...e, reflDb, flags }, 40000);
    assert.equal(at(null), true); assert.equal(at(-40), true); assert.equal(at(-30), false); assert.equal(at(null, ['end-at-reflection-top']), false);
  });
  it('an older end before the labeled splitter is not the end: light reached the splitter', () => {
    const t = read(dark(5)), e = lightEndOf(t)!, other = { ...e, id: 'eng-90', xM: 12000 };
    const v = applyLabels({ ...t, events: [...t.events, other].sort((x, y) => x.xM - y.xM) }, { [e.id]: 'splitter' });
    assert.equal(lightEndOf(v), null);
    assert.equal(continuityOf(v, 40000), 'cannot_tell');
  });
  for (const seed of [5, 6, 7]) it(`labeled a splitter by a person it is cannot tell, never reaches or PASS (seed ${seed})`, () => {
    const t = read(dark(seed)), v = applyLabels(t, { [lightEndOf(t)!.id]: 'splitter' });
    for (const exp of [40000, 30000, 21500]) assert.equal(continuityOf(v, exp), 'cannot_tell', String(exp));
  });
});

describe('fiber past an end at a reflection', () => {
  const dx = 4, W = 100;
  const of = (n: number, f: (x: number) => number, noise = 0.05) => { const g = gauss(3); return { trace: Float32Array.from({ length: n }, (_, i) => f(i * dx) + noise * g()), n, dx, x0M: 0, pulseWidthM: W, maxDbKm: 0.5, nominalDbKm: 0.2 }; };
  it('past the tail it falls as fiber to its own end: no proof of a break', () => {
    assert.equal(endDoubtAt(of(5000, (x) => (x < 5000 ? -20 - 0.0002 * x : x < 15000 ? -22 - 0.0002 * x : -40)), 5000, false, false, 5600), 'fiber-goes-on-past-end');
  });
  it('a floor falling as fiber over a part of it only, with no end after it, is no fiber', () => {
    assert.equal(endDoubtAt(of(5000, (x) => (x < 5000 ? -20 - 0.0002 * x : -38 - 0.0002 * Math.min(x - 5000, 9000))), 5000, false), null);
  });
  it('a coarse record whose last samples hold the fall: the floor is read after it', () => {
    const g = gauss(4), y = Float32Array.from({ length: 124 }, (_, i) => (i < 108 ? -20 - 0.2 * i + 0.02 * g() : -54 + 1.5 * g()));
    const f = lastRunFloor(y, 2.4, 0, 850, null, -40);
    assert.ok(f && Math.abs(f.floorDb + 54) < 1.5, JSON.stringify(f));
  });
});


describe('a loss over its limit by less than its own noise is not graded', () => {
  const noisy = (lossDb: number, floorDb: number, seed = 5) => read(shot({ fiberM: 20000, recordM: 60000, floorDb, seed, refl: 8, loss: (x) => (x > 12000 ? lossDb : 0) }));
  const splice = (lossDb: number, lossSeDb: number) => ({ id: 'sor-7', source: 'sor' as const, index: 7, xM: 12000, type: 'nonreflective' as const, lossDb, lossSeDb, reflDb: null, saturated: false, attBeforeDbPerKm: 0.2, flags: [] });
  it('the error follows the noise, and a quiet trace reads a loss well', () => {
    const se = (floorDb: number) => noisy(1, floorDb).events.find((e) => e.type === 'nonreflective' && Math.abs(e.xM - 12000) < 300)?.lossSeDb;
    const quiet = se(-50), loud = se(-32);
    assert.ok(quiet !== undefined && quiet < 0.02, String(quiet));
    assert.ok(loud === undefined || loud > 3 * quiet!, String(loud));
  });
  it('0.42 dB against 0.30: not graded at +/- 0.2 dB, FAIL at +/- 0.05 dB; 1 dB fails either way', () => {
    const t = noisy(0, -50), p = resolveProfile(DEFAULT_PROFILE_ID);
    const all = (lossDb: number, lossSeDb: number) => {
      const v = { ...t, events: [...t.events, splice(lossDb, lossSeDb)].sort((a, b) => a.xM - b.xM) };
      return grade(v, defineSpan(v, {}), p, 1550);
    };
    const check = (lossDb: number, lossSeDb: number) => all(lossDb, lossSeDb).checks.find((c) => c.eventId === 'sor-7' && c.name === 'splice loss')!;
    // (a reading over the limit is never a PASS of the fiber)
    const g = all(0.42, 0.1);
    assert.deepEqual([g.pass, g.notGraded], [false, true]); assert.match(g.summary, /^NOT GRADED/);
    const open = check(0.42, 0.1);
    assert.equal(open.pass, null); assert.match(open.why, /too noisy to grade; use more averaging or a longer pulse/);
    assert.equal(check(0.42, 0.025).pass, false);
    assert.equal(check(1, 0.1).pass, false);
    assert.equal(check(0.2, 0.1).pass, true);
  });
  it('a broken fiber fails however noisy a loss on it reads', async () => {
    const { stored } = await analyzeBytes(ctx, shot({ fiberM: 20000, recordM: 60000, floorDb: -50, refl: 8 }), 'x.sor');
    const e = splice(0.42, 0.1), v = { ...stored, trace: { ...stored.trace, events: [...stored.trace.events, e].sort((a, b) => a.xM - b.xM) } };
    const whole = (await gradeStored(v, { expected_length_m: 20000 })).grade, broken = (await gradeStored(v, { expected_length_m: 30000 })).grade;
    assert.deepEqual([whole.continuity, whole.pass, whole.notGraded], ['reaches', false, true], whole.summary);
    assert.deepEqual([broken.continuity, broken.pass, broken.notGraded], ['break', false, undefined], broken.summary);
  });
});
