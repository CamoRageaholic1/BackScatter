/**
 * Records hardly longer than the fiber (2.4.1): the noise floor is read back from the end of the record, and an end the
 * samples speak against is cannot tell, never a break. Simulated records only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { analyzeTrace } from '../src/trace/analyze.js';
import { continuityOf, darkBreak, lightEndOf, unclearBreak } from '../src/trace/continuity.js';
import { applyLabels } from '../src/trace/labels.js';
import { DARK_BREAK_WARNING } from '../src/tools/finding.js';
import { beforeTailM, endDoubtAt, fallReads, loneSpikePast, strongReflectionAfter, notAnEcho } from '../src/trace/end-doubt.js';
import { lastRunFloor, shownFlat } from '../src/trace/last-run-floor.js';
import { estimateFloor } from '../src/trace/levels.js';
import { grade } from '../src/span/grade.js';
import { DEFAULT_PROFILE_ID, resolveProfile } from '../src/span/profiles.js';
import { defineSpan } from '../src/span/span.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { templateAnswer } from '../src/agent/deterministic.js';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';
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

describe('the receiver recovering from an open end is no light past it (real instrument files)', () => {
  // (file, meters past the stated end at which the fiber is broken: 6416e8b said break at each)
  const past: Array<[string, number[]]> = [
    ['example1-noyes-ofl280-fastreporter-save.sor', [500, 2500]], ['example2-exfo-maxtester730c.sor', [97, 150, 224]], ['example3-anritsu-accessmastermt9085.sor', [798, 1278]],
    ['example4-exfo-ftb4ftbx730c-mfdgainer-1310nm.sor', [94, 116]], ['example4-exfo-ftb4ftbx730c-mfdgainer-1550nm.sor', [116, 145]], ['example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor', [150]],
  ];
  for (const [file, at] of past) it(file, () => {
    const t = analyzeTrace(parseSor(readFileSync(new URL(`./fixtures/sor/${file}`, import.meta.url)))), end = lightEndOf(t)!;
    for (const m of at) assert.equal(continuityOf(t, end.xM + m), 'break', `${m} m past the end`);
    assert.equal(continuityOf(t, end.xM), 'reaches');
  });
  it('a slope the noise hides is no proof of light: tails of 5 to 10 dB per km at low signal', () => {
    const g = gauss(11);
    for (const k of [5, 7, 10]) {
      // (150 m of tail, 4 m a sample, with 1.5 dB of noise: the slope cannot be read)
      const y = Float32Array.from({ length: 600 }, (_, i) => -20 - i * 0.0008 - (i > 300 ? 3 + (i - 300) * 0.004 * k : 0) + (i > 300 ? 1.5 * g() : 0));
      const s = { trace: y, n: 600, dx: 4, x0M: 0, pulseWidthM: 10, maxDbKm: 1.5, nominalDbKm: 0.35 };
      assert.notEqual(fallReads(s, 1220, 1370), 'fiber', `${k} dB per km`);
      assert.notEqual(endDoubtAt(s, 1200, false, false, 1200, 1200, 1370), 'fiber-goes-on-past-end', `${k} dB per km`);
    }
  });
  it('a proof of light does not walk down a receiver tail: it ends at the reflection, listed or not', () => {
    // (100 ns, a strong break at 2,000 m, the trace 2 dB lower after it and falling 18 dB per km for 600 m)
    const g = gauss(3), y = Float32Array.from({ length: 6000 }, (_, i) => {
      const x = i * 0.5; if (x >= 2000 && x < 2010) return -8;
      return (x < 2000 ? -20 - x * 0.00035 : x < 2600 ? -22.7 - (x - 2010) * 0.018 : -33.3) + 0.02 * g();
    });
    const s = { trace: y, n: 6000, dx: 0.5, x0M: 0, pulseWidthM: 10, maxDbKm: 1.5, nominalDbKm: 0.35 };
    for (const listed of [[2000], []]) { const at = beforeTailM(s, 2400, listed); assert.ok(at >= 1990 && at <= 2002, `ends at ${at}`); }
    // (multimode at 850 nm: the event search takes up to 9 dB per km for fiber, a tail of 6 is none)
    const mm = { ...s, maxDbKm: 9, nominalDbKm: 2.5, trace: Float32Array.from(y, (_, i) => -20 - i * 0.003 + 0.02 * g()) };
    assert.equal(fallReads(mm, 100, 1500), 'steeper');
    // (one step is no tail, and a tail with the floor after it is no fiber, whatever the average slope)
    const step = { ...s, trace: Float32Array.from(y, (_, i) => -20 - i * 0.000175 - (i > 2000 ? 3 : 0) + 0.02 * g()) };
    assert.equal(fallReads(step, 500, 1500), 'unclear');
    const both = { ...s, trace: Float32Array.from(y, (_, i) => (i < 400 ? -20 - i * 0.0025 : -21) + 0.02 * g()) };
    assert.equal(fallReads(both, 0, 1200) === 'fiber' && fallReads(both, 0, 400) === 'fiber', false);
    // (a flat floor falls no faster than fiber, and is none)
    const flat = { ...s, trace: Float32Array.from(y, () => -30 + 0.02 * g()) };
    assert.equal(fallReads(flat, 200, 2500), 'unclear');
    // (a connector on a fiber: the same reflection, and fiber after it)
    const on = { ...s, trace: Float32Array.from(y, (v, i) => (i * 0.5 >= 2010 ? -20.5 - i * 0.5 * 0.00035 + 0.02 * g() : v)) };
    assert.equal(beforeTailM(on, 2400, [2000]), 2400);
  });
  it('and a break with such a stretch past it is low confidence', () => {
    const end = { xM: 1200 } as TraceEvent;
    assert.equal(unclearBreak({ unclearPastEnd: { endM: 1200 } } as AnalyzedTrace, end), true);
    assert.equal(unclearBreak({ unclearPastEnd: { endM: 900 } } as AnalyzedTrace, end), false);
    assert.equal(unclearBreak({} as AnalyzedTrace, end), false);
  });
  it('but fiber proven far past an end stands against a break there: 120 km at 10 us, a splice read as the end', () => {
    const y = Float32Array.from({ length: 4000 }, (_, i) => -20 - i * 0.0035 - (i > 2000 ? 1 : 0)), s = { trace: y, n: 4000, dx: 10, x0M: 0, pulseWidthM: 100, maxDbKm: 1.5, nominalDbKm: 0.35 };
    assert.equal(fallReads(s, 20200, 38000), 'fiber');
    assert.equal(endDoubtAt(s, 20000, false, false, 20000, 20000, 38000), 'fiber-goes-on-past-end');
    const tail = { ...s, trace: Float32Array.from(y, (v, i) => (i > 2000 ? v - (i - 2000) * 0.1 : v)) };
    assert.equal(fallReads(tail, 20200, 21000), 'steeper');
  });
});

describe('an end placed inside its own reflection does not flatter the fiber before it', () => {
  // (10 ns, no event table: the reflection climbs over 3 m; the end is put 4 m past its start, as the engine does on real shapes)
  const shot = (att: number) => {
    const g = gauss(29), dx = 0.25, y = Array.from({ length: 5200 }, (_, i) => { const x = i * dx, end = -20 - (att * 600) / 1000; return (x < 2 ? -6 : x < 600 ? -20 - (att * x) / 1000 : x < 603 ? end + 5 * (x - 600) + 3 : x < 604 ? end + 18 : -50) + 0.02 * g(); });
    return writeSor({ wavelengthNm: 1550, pulseNs: 10, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: dx, samplesDb: y, averagingTimeS: 30, events: [] });
  };
  const graded = async (att: number) => {
    const { stored } = await analyzeBytes(ctx, shot(att), 'rise.sor'), t = stored.trace, end = lightEndOf(t)!.xM;
    const trace = { ...t, endM: 604, events: t.events.map((e) => (Math.abs(e.xM - end) < 0.01 ? { ...e, xM: 604 } : e)) };
    return (await gradeStored({ ...stored, trace }, {})).grade;
  };
  for (const att of [0.5, 0.8, 1]) it(`${att} dB per km fails, at its own value`, async () => {
    const c = (await graded(att)).checks.filter((k) => /attenuation/.test(k.name));
    assert.ok(c.some((k) => k.pass === false && Math.abs(k.value! - att) < 0.05), JSON.stringify(c.map((k) => [k.name, k.value, k.pass])));
  });
  it('0.2 dB per km does not fail', async () => { const g = await graded(0.2); assert.ok(g.pass || g.notGraded, g.summary); });
});

describe('an echo starts no receiver tail', () => {
  // (the reflections of a healthy fiber of 1,256 m whose connector loss read as a FAIL: the last one is the echo of its end)
  it('the reflection at twice the distance of another is left out, any other stays', () => {
    assert.deepEqual([2512.5, 1256.8, 1254.8].filter(notAnEcho(1.02)), [1256.8, 1254.8]);
    assert.deepEqual([2400, 1256.8].filter(notAnEcho(1.02)), [2400, 1256.8]);
  });
});

describe('what the fit before the end leaves out never passes a fiber (FL4 in the 2.4.1 review)', () => {
  // (30 ns, 1,500 m; a 4 dB connector n pulse widths before the open end, not in the OTDR's table)
  const shot = (o: { n: number; loss: number; endRefl: boolean }) => {
    const g = gauss(31), dx = 0.5, W = 3.06, c = 1500 - o.n * W, top = (x: number, at: number, h: number) => (x < at || x > at + 12 ? -Infinity : h - 4 * Math.max(0, x - at - W));
    const y = Array.from({ length: 6600 }, (_, i) => { const x = i * dx, f = -20 - 0.0002 * x - (x > c ? o.loss : 0); return (x < 3 ? -6 : Math.max(x < 1500 ? f : -52, o.loss ? top(x, c, -6) : -Infinity, o.endRefl ? top(x, 1500, -7) : -Infinity)) + 0.02 * g(); });
    return writeSor({ wavelengthNm: 1550, pulseNs: 30, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: dx, samplesDb: y, averagingTimeS: 30,
      events: [{ distanceM: 1500, spliceLossDb: 0, reflectanceDb: o.endRefl ? -30 : null, slopeDbPerKm: 0.2, isEnd: true, kind: o.endRefl ? 'reflective' : 'nonreflective' }] });
  };
  const g = async (o: Parameters<typeof shot>[0]) => { const { stored } = await analyzeBytes(ctx, shot(o), 'near.sor'); return (await gradeStored(stored, { expected_length_m: 1500 })).grade; };
  for (const endRefl of [true, false]) for (const n of [5, 8, 11]) it(`a 4 dB connector ${n} pulse widths before the end${endRefl ? '' : ', no reflection at the end'}: no PASS`, async () => {
    const r = await g({ n, loss: 4, endRefl }); assert.equal(r.pass, false, r.summary);
  });
  it('the same fiber without it passes', async () => { const r = await g({ n: 5, loss: 0, endRefl: true }); assert.ok(r.pass, r.summary); });
});

describe('a slope that only a part of a cut-short record makes fails no fiber (FL7 in the 2.4.1 review)', () => {
  // (light from past the range folds back as a lump on the second quarter; the fiber itself falls 0.21 dB per km, or 0.6)
  // (and can leave the trace lower behind it: the line over the whole record then reads a span loss the fiber does not have)
  const lit = async (att: number, lump: number, lower = 0, n = 3000, to = 330) => {
    const g = gauss(37), y = Array.from({ length: n }, (_, x) => (x < 5 ? -6 : 10 * Math.log10(10 ** ((-20 - (att * x) / 1000 - (x >= to ? lower : 0)) / 10) + (lump && x > to - (n < 3000 ? 15 : 30) && x < to ? 10 ** ((-20 + lump) / 10) : 0))) + 0.02 * g());
    const { stored } = await analyzeBytes(ctx, writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, averagingTimeS: 30, events: [] }), 'fold.sor');
    return (await gradeStored(stored, {})).grade.checks.filter((c) => /attenuation|span loss/.test(c.name));
  };
  it('a lump on good fiber: not a fail; an even 0.6 dB per km: still a fail', async () => {
    const good = await lit(0.21, 14); assert.ok(good.every((c) => c.pass !== false), JSON.stringify(good));
    const low = await lit(0.21, 5, 1.8, 1500, 240); assert.ok(low.every((c) => c.pass !== false), JSON.stringify(low));
    assert.ok((await lit(0.6, 0)).some((c) => c.pass === false));
  });
});

describe('a span loss over the budget on one of the two lines before the end only makes no FAIL', () => {
  it('both lines over: a FAIL; one of them within: not graded; within on both: a PASS', () => {
    const bytes = writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: Array.from({ length: 6000 }, (_, x) => (x < 5 ? -6 : x < 4000 ? -20 - 0.0002 * x : -50) + 0.01 * Math.sin(x)), averagingTimeS: 30,
      events: [{ distanceM: 4000, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }] });
    const t = analyzeTrace(parseSor(bytes)), span = defineSpan(t, { sor: parseSor(bytes) }), limits = resolveProfile(DEFAULT_PROFILE_ID);
    const budget = (levelDb: number, oneLineDb?: number) => grade(t, { ...span, loss: { ...span.loss, levelDb, levelUncertaintyDb: 0.01, oneLineDb } }, limits, 1550).checks.find((c) => c.name === 'span loss vs budget')!;
    const over = budget(0).limit! + 1;
    assert.equal(budget(over).pass, false); assert.equal(budget(over, 0.5).pass, false);
    assert.equal(budget(over, 1.5).pass, null); assert.equal(budget(over - 1.2, 1.5).pass, true);
  });
});

describe('an attenuation over the limit by less than the noise of the reading is not graded', () => {
  const noisy = async (att: number, sd: number) => {
    const g = gauss(23), y = Array.from({ length: 2000 }, (_, x) => (x < 3 ? -6 : x < 600 ? -20 - (att * x) / 1000 : x < 612 ? -8 : -60) + sd * g());
    const { stored } = await analyzeBytes(ctx, writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, averagingTimeS: 30,
      events: [{ distanceM: 600, spliceLossDb: 0, reflectanceDb: -14.7, slopeDbPerKm: att, isEnd: true, kind: 'reflective' }] }), 'att.sor');
    return (await gradeStored(stored, {})).grade.checks.filter((c) => /attenuation/.test(c.name));
  };
  it('0.43 dB per km on 600 m of noisy trace: no fail; 1 dB per km there, or 0.43 on a quiet trace: fails', async () => {
    const near = await noisy(0.43, 0.4); assert.ok(near.length && near.every((c) => c.pass !== false), JSON.stringify(near));
    assert.ok((await noisy(1, 0.4)).some((c) => c.pass === false));
    assert.ok((await noisy(0.43, 0.01)).some((c) => c.pass === false));
  });
});

describe('a receiver tail that fills a short record is no fiber, and fails none', () => {
  // (100 ns, a marked open end at 4,000 m and a record 15 % longer; past the end the trace falls 60, then 9 dB per km)
  const short = (o: { att: number; past: 'tail' | 'fiber' | 'tail, then a flat floor'; noTable?: boolean }) => {
    const g = gauss(17), dx = 1, y: number[] = [], L = 4000, end = -20 - (o.att * L) / 1000;
    for (let x = 0; x < 4600; x += dx) {
      const d = x - L - 12, tail = end - 1.5 - 3 * (1 - Math.exp(-Math.max(0, d) / 50)) - 0.009 * d;
      const v = x < L ? -20 - (o.att * x) / 1000 : d < 0 ? end + 14 : o.past === 'fiber' ? end - 0.3 - (o.att * d) / 1000 : o.past === 'tail' ? tail : Math.max(tail, end - 6);
      y.push(x < 3 ? -6 : v + 0.03 * g());
    }
    return writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: dx, samplesDb: y, averagingTimeS: 30,
      events: o.noTable ? [] : [{ distanceM: 2000, spliceLossDb: 0.05, reflectanceDb: null, slopeDbPerKm: o.att, isEnd: false, kind: 'nonreflective' }, { distanceM: L, spliceLossDb: 0, reflectanceDb: -20, slopeDbPerKm: o.att, isEnd: true, kind: 'reflective' }] });
  };
  const graded = async (b: Uint8Array) => { const { stored } = await analyzeBytes(ctx, b, 'tail.sor'); return { stored, g: (await gradeStored(stored, {})).grade }; };
  for (const past of ['tail', 'tail, then a flat floor'] as const) it(`${past}: the end stays at the reflection, and the fiber does not fail`, async () => {
    const { stored, g } = await graded(short({ att: 0.2, past }));
    assert.ok(Math.abs(lightEndOf(stored.trace)!.xM - 4000) < 15, `end at ${lightEndOf(stored.trace)!.xM}`);
    assert.ok(g.pass || g.notGraded, g.summary);
  });
  it('a second reflection as strong as the first, further on in the tail: the fiber does not end at the first', async () => {
    const g = gauss(41), y = Array.from({ length: 4600 }, (_, x) => { const d = x - 4012; return (x < 3 ? -6 : x < 4000 ? -20 - 0.0002 * x : d < 0 ? -6.8 : x >= 4090 && x < 4102 ? -6.9 : -22.3 - 3 * (1 - Math.exp(-d / 50)) - 0.009 * d) + 0.03 * g(); });
    const { stored } = await analyzeBytes(ctx, writeSor({ wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 1, samplesDb: y, averagingTimeS: 30, events: [] }), 'two.sor');
    assert.ok(lightEndOf(stored.trace)!.xM > 4080, `end at ${lightEndOf(stored.trace)!.xM}`); assert.equal((await gradeStored(stored, {})).grade.pass, false);
  });
  it('only a reflection as strong as the first counts, never an echo or one crest of the noise', () => {
    const at = (h: number, len: number) => ({ trace: Float32Array.from({ length: 400 }, (_, i) => (i >= 100 && i < 112 ? -7 : i >= 200 && i < 200 + len ? h : -25)), n: 400, dx: 1, x0M: 0, pulseWidthM: 10, maxDbKm: 1.5, nominalDbKm: 0.22 });
    assert.equal(strongReflectionAfter(at(-7.5, 12), 100), true);
    assert.equal(strongReflectionAfter(at(-14, 12), 100), false);
    assert.equal(strongReflectionAfter(at(-7, 1), 100), false);
  });
  it('light past the marker is still light: the end is the end of the record', async () => {
    const { stored } = await graded(short({ att: 0.2, past: 'fiber' }));
    assert.ok(lightEndOf(stored.trace)!.xM > 4500);
  });
  it('no event table: the fiber before the reflection is graded on its own slope, never on the tail', async () => {
    const good = (await graded(short({ att: 0.2, past: 'tail', noTable: true }))).g;
    assert.ok(good.checks.every((c) => !/attenuation|budget/.test(c.name) || c.pass !== false), good.summary);
    const bad = (await graded(short({ att: 0.6, past: 'tail', noTable: true }))).g;
    assert.ok(bad.checks.some((c) => /attenuation/.test(c.name) && c.pass === false && Math.abs(c.value! - 0.6) < 0.05), JSON.stringify(bad.checks.map((c) => [c.name, c.value, c.pass])));
  });
  it('an attenuation clearly over the limit still fails, with a tail or with fiber past the marker, and one under it does not', async () => {
    // (the attenuation checks alone: the made reflection at 4,000 m is over its own limit, whatever the fiber does)
    const failed = async (att: number, past: 'tail' | 'fiber') => (await graded(short({ att, past }))).g.checks.filter((c) => /attenuation/.test(c.name) && c.pass === false).map((c) => c.value!);
    for (const past of ['tail', 'fiber'] as const) {
      for (const att of [0.6, 1]) { const f = await failed(att, past); assert.ok(f.length > 0 && Math.abs(f[0] - att) < 0.1 * att, `${att} dB per km, ${past}: ${f}`); }
      assert.deepEqual(await failed(0.3, past), [], past);
    }
  });
});

describe('noise after the table\'s end marker', () => {
  // 20 us at 80 m samples: a window of the floor estimate is 103 samples, and the table's marker leaves fewer than that
  const dx = 80, W = 2042, breakM = 60000, markerM = 110000, recordM = 121000;
  const noisy = (seed: number, refl: number) => {
    const g = gauss(seed), y: number[] = [];
    for (let i = 0; i < Math.round(recordM / dx); i++) {
      const x = i * dx, end = refl ? markerM : breakM, light = x < end ? 10 ** ((-32 - (refl ? 0.0001 : 0.0002) * x) / 5) : 0;
      const top = refl && x >= markerM && x < markerM + W ? 10 ** (refl / 5) : 0, v = light + top + 10 ** (-53 / 5) * g();
      y.push(i < 3 ? -15 : Math.max(-60, v > 0 ? 5 * Math.log10(v) : -60));
    }
    return writeSor({ wavelengthNm: 1550, pulseNs: 20000, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: dx, samplesDb: y, averagingTimeS: 3,
      events: [{ distanceM: markerM, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: true, kind: 'reflective' }] });
  };
  it('the floor is measured in what is left, not taken as the clip level', () => {
    const g = gauss(3), y = Float32Array.from({ length: 1000 }, () => { const v = 10 ** (-53 / 5) * g(); return Math.max(-60, v > 0 ? 5 * Math.log10(v) : -60); });
    const f = estimateFloor(y, 900, 25.5, 0, dx);
    assert.ok(Math.abs(f.floorDb + 53.7) < 1.5, JSON.stringify(f));
  });
  it('an end reflection in what is left does not raise the floor, and the floor is never under the clip level', () => {
    const g = gauss(4), noise = (clip: number) => { const v = 10 ** (-53 / 5) * g(); return Math.max(clip, v > 0 ? 5 * Math.log10(v) : clip); };
    const lit = Float32Array.from({ length: 1000 }, (_, i) => (i >= 936 && i < 955 ? -35 : noise(-60)));
    assert.ok(estimateFloor(lit, 970, 25.5, 0, dx).floorDb < -51, 'the reflection is left out');
    const cut = Float32Array.from({ length: 1000 }, () => noise(-51));
    assert.ok(estimateFloor(cut, 900, 25.5, 0, dx).floorDb >= -51, 'not under the clip level');
  });
  it('a fiber broken 50 km short of the marker never reaches it on noise', () => {
    for (let seed = 1; seed <= 40; seed++) assert.notEqual(continuityOf(read(noisy(seed, 0)), markerM), 'reaches', `seed ${seed}`);
  });
  it('a fiber whose far end is seen there still reaches', () => {
    for (let seed = 1; seed <= 10; seed++) assert.equal(continuityOf(read(noisy(seed, -30)), markerM), 'reaches', `seed ${seed}`);
  });
});
