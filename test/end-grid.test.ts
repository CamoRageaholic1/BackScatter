/**
 * The end-of-fiber grid (test/end-grid-cases.ts): breaks by reflectance, pulse width, where the table's
 * end marker sits and what lies before the break; healthy fibers that reach the expected length; and
 * every case named in the reviews. Each cell states the outcome class the product must give: a break,
 * reaches the expected length, or cannot tell (not a break, does not reach, never PASS). This is the
 * regression test for the end rule: a change to it answers to every cell at once.
 * GRID_PRINT=1 prints the whole table.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deterministicAsk } from '../src/agent/deterministic.js';
import { withUnits } from '../src/units.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault, type FaultFinding } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { allGridCases, allGridCasesFull, sweepCases, type GridCase, type OutcomeClass } from './end-grid-cases.js';
import { endAllowance, pulseWidthOf, unresolvedShortfall } from '../src/trace/continuity.js';
import { ctxOver, testConfig, testCtx } from './service-doubles.js';
import { parseSor } from '../src/sor/parse.js';
import { analyzeTrace, pickFaultEvent } from '../src/trace/analyze.js';
import { TraceStore } from '../src/store.js';
import { makeAnalyzer } from '../src/tools/service.js';
import { FAMILIES, FAMILY_GATES, FULL_RUN_ONLY, UNBROKEN_BASE_BREAKS, type FamilyCase } from './end-families.js';
import { gradeLabel, KNOWN_FAMILY_ROWS, KNOWN_GRID_ROWS, knownMismatch } from './end-known.js';

/** A distance as the answer writes it in meters ("9,797.5 m", "10.000 km"), in meters. */
const meters = (num: string, unit: string) => Number(num.replace(/,/g, '')) * (unit === 'km' ? 1000 : 1);
const DIST = '([\\d,]+(?:\\.\\d+)?) (km|m)\\b';
/**
 * The answer's own arithmetic: where it says the light ends (A, +/- P), how far short (S) and the expected
 * length (E) must agree, E - A = S within the stated range. Null when the answer states no shortfall.
 */
export function arithmeticOf(answer: string): string | null {
  const s = new RegExp(DIST + ' short of (?:the expected length|it)').exec(answer);
  const a = new RegExp('ends at ' + DIST).exec(answer);
  const p = new RegExp('\\+/- ' + DIST).exec(answer.slice(a ? a.index : 0));
  const e = new RegExp('expected length \\(' + DIST).exec(answer);
  if (!s || !a || !p || !e) return null;
  const [A, S, E] = [meters(a[1], a[2]), meters(s[1], s[2]), meters(e[1], e[2])];
  // to display rounding, not to the +/-: half a unit of the last digit shown, for each of the three numbers
  const half = (num: string, unit: string) => 0.5 * 10 ** -((num.split('.')[1] ?? '').length) * (unit === 'km' ? 1000 : 1);
  const tol = half(a[1], a[2]) + half(s[1], s[2]) + half(e[1], e[2]) + 1e-6;
  if (Math.abs(E - A - S) > tol) return `the answer's numbers disagree: ${E} - ${A} != ${S} (display rounding ${tol.toFixed(2)} m)`;
  // a shortfall the answer prints as larger than the records allowance it prints never reads as reaching by it
  const r = new RegExp('inside the ' + DIST + ' allowed for records').exec(answer);
  if (r && /^No break found/.test(answer) && S > meters(r[1], r[2])) return `the answer reaches by a records allowance smaller than its shortfall: ${S} > ${meters(r[1], r[2])}`;
  return null;
}

export function classOf(f: FaultFinding): OutcomeClass | 'pass-without-reaching' | 'other' {
  if (f.outcome === 'break') return 'break';
  if (f.reachesExpected === true) return 'reaches';
  if (f.reachesExpected === false) return f.grade?.pass === true ? 'pass-without-reaching' : 'cannot';
  return 'other';
}

async function judge(c: GridCase): Promise<{ got: string; ok: boolean; line: string }> {
  // each case its own pools, as before, and closed after it: a fault answer on a loss pick now runs its possible-gainer
  // readings in a measure worker, and thousands of cases left open would leave thousands of worker threads running
  const deps = defaultDeps(testConfig({}));
  try {
    return await judgeIn(testCtx({}, deps), c);
  } finally {
    await deps.close?.();
  }
}

async function judgeIn(ctx: ReturnType<typeof testCtx>, c: GridCase): Promise<{ got: string; ok: boolean; line: string }> {
  const st = (await analyzeBytes(ctx, c.bytes(), 'grid.sor')).stored;
  const launchM = st.trace.launch.detected && st.trace.launch.xM !== null ? st.trace.launch.xM : 0;
  const f = await findFault(ctx, { traceId: st.id, expectedLengthM: Math.max(1, c.expectedEndM - launchM) });
  const got = classOf(f);
  let ok = c.mustEither ? (c.mustEither as string[]).includes(got) : got === c.must;
  // cannot tell is allowed in the stretch a strong reflection's tail hides (the expected end at or before
  // the tail's end plus the end tolerance), and never outside it
  if (!ok && got === 'cannot') {
    const h = st.trace.endTail, X = c.expectedEndM;
    if (h && X > h.reflectionM && X <= h.tailEndM + endAllowance(st.trace, X).toleranceM) { ok = true; hiddenCannot.push({ name: c.name, offsetW: (X - h.reflectionM) / pulseWidthOf(st.trace) }); }
    // (and in the round-five band: a shortfall past the shot's +/- inside what the pulse cannot resolve)
    else if (unresolvedShortfall(st.trace, X)) { ok = true; bandCannot.push(c.name); }
  }
  // a break so close to the expected length that it is inside the records allowance reads as reaching, by design
  if (!ok && c.recordsReachOk && got === 'reaches') ok = true;
  let got2 = '';
  let arithmeticWrong = false;
  // every answer's stated end, shortfall and expected length agree arithmetically within its stated range
  {
    // (in meters, so the numbers parse; the arithmetic is the same in feet)
    const a = await withUnits('m', () => deterministicAsk(ctx, { traceId: st.id, expectedLengthM: Math.max(1, c.expectedEndM - launchM) }));
    const wrong = arithmeticOf(a.answer);
    if (/ short of (the expected length|it)/.test(a.answer)) arithmeticRead.n++;
    if (wrong) { ok = false; arithmeticWrong = true; got2 += ` (${wrong}: ${a.answer.slice(0, 200)})`; }
  }
  // cannot tell: the words say so too (no PASS, no "reaches", no "no end of the light was found")
  if (ok && got === 'cannot') {
    const a = await deterministicAsk(ctx, { traceId: st.id, expectedLengthM: Math.max(1, c.expectedEndM - launchM) });
    if (/PASS|reaches its expected length|no end of the light was found/.test(a.answer)) { ok = false; got2 = ' (answer: ' + a.answer.slice(0, 160) + ')'; }
    if (f.continuity !== 'cannot_tell') { ok = false; got2 += ' (continuity ' + f.continuity + ')'; }
  }
  let where = '';
  if (f.point.rangeNearM !== undefined || f.point.rangeFarM !== undefined) widened.push({ name: c.name, from: f.point.plusMinusM, to: Math.max(f.point.displayM - (f.point.rangeNearM ?? f.point.displayM), (f.point.rangeFarM ?? f.point.displayM) - f.point.displayM) + f.point.plusMinusM, right: c.atM !== undefined && Math.abs(f.point.displayM - c.atM) <= (c.tolM ?? 50) });
  if (ok && got === 'break' && c.atM !== undefined) {
    const off = Math.abs(f.point.displayM - c.atM);
    // the stated range: the shot's +/- around the position, or the one-sided stretch with the +/- at each side
    const lo = (f.point.rangeNearM ?? f.point.displayM) - f.point.plusMinusM, hi = (f.point.rangeFarM ?? f.point.displayM) + f.point.plusMinusM;
    where = ` at ${f.point.displayM.toFixed(0)} m +/- ${f.point.plusMinusM.toFixed(0)}${f.point.rangeNearM !== undefined || f.point.rangeFarM !== undefined ? ` (range ${lo.toFixed(0)} to ${hi.toFixed(0)})` : ''} (break at ${c.atM.toFixed(0)}, want within ${(c.tolM ?? 50).toFixed(0)})`;
    // the break lies inside the answer's own stated range, always, exactly
    const slack = c.rangeSlackM ?? 0;
    const inRange = c.atM >= lo - slack - 1e-6 && c.atM <= hi + slack + 1e-6;
    // off the position: right only as a stated stretch (one-sided range, or the named place and the trace's end
    // of the light apart, said in the warnings)
    const ranged = f.point.rangeNearM !== undefined || f.point.rangeFarM !== undefined;
    const honest = ranged && (f.point.narrowPlusMinusM === undefined || f.warnings.some((w) => /apart, against this shot's \+\/-/.test(w)));
    // never a symmetric figure wider than the shot's own
    const narrow = Math.max(pulseWidthOf(st.trace), st.trace.meta.spacingM || 0, 1);
    ok = inRange && f.point.plusMinusM <= narrow + 0.05 && (off <= (c.tolM ?? 50) || (!!c.honestRange && honest));
  }
  if (ok && got === 'break') ok = f.grade?.pass === false && f.continuity === 'break';
  // a known result the owner accepted (test/end-known.ts): right only while it reads exactly its pin, never PASS
  const pin = KNOWN_GRID_ROWS.get(c.name);
  if (pin) {
    const why = knownMismatch(pin, { cls: got, grade: gradeLabel(f.grade), conf: f.confidence });
    ok = why === null && !arithmeticWrong;
    if (why) got2 += ` (${why})`;
  }
  return { got, ok, line: `${ok ? 'ok  ' : 'FAIL'} ${c.name.padEnd(86)} must ${(c.mustEither ? c.mustEither.join('|') : c.must).padEnd(7)} got ${got}${where}${got2} (conf ${f.confidence})` };
}

/** Healthy or broken fibers that read cannot tell because a reflection's tail hides the expected end (for the report). */
export const hiddenCannot: Array<{ name: string; offsetW: number }> = [];
/** Cells that read cannot tell in the pulse band instead of their strict class (for the report). */
export const bandCannot: string[] = [];
const hiddenSummary = (label: string) => {
  const healthy = hiddenCannot.filter((h) => /^connector:|healthy/.test(h.name));
  const offs = healthy.map((h) => h.offsetW).sort((a, b) => a - b);
  const bandHealthy = bandCannot.filter((n) => /^connector:|healthy/.test(n)).length;
  const out = `${label}: ${hiddenCannot.length} cannot tell in a tail's hidden stretch (${healthy.length} healthy, at ${offs.length ? offs[0].toFixed(1) + ' to ' + offs[offs.length - 1].toFixed(1) : '-'} pulse widths past the reflection); ${bandCannot.length} in the pulse band (${bandHealthy} healthy)`;
  hiddenCannot.length = 0;
  bandCannot.length = 0;
  return out;
};
/** How many answers stated a shortfall the arithmetic check read (it must not be vacuous). */
const arithmeticRead = { n: 0 };
/** Answers whose +/- was widened to cover the trace's end (counted for the report). */
const widened: Array<{ name: string; from: number; to: number; right: boolean }> = [];
const widenedSummary = (label: string) => {
  const rightOnes = widened.filter((w) => w.right);
  const show = (w?: { name: string; from: number; to: number }) => (w ? `${w.from.toFixed(0)} -> ${w.to.toFixed(0)} m (${w.name})` : 'none');
  const byAbs = (xs: typeof widened) => [...xs].sort((p, q) => q.to - p.to)[0];
  return `${label}: ${widened.length} answers widened (${rightOnes.length} of them already at the right place); widest ${show(byAbs(widened))}; widest of those at the right place ${show(byAbs(rightOnes))}`;
};

describe('end-of-fiber grid', () => {
  it('every cell gives the outcome class it must', async () => {
    // (GRID_ONLY=<regex> runs only the cells whose names match, to work on one family)
    const only = process.env.GRID_ONLY ? new RegExp(process.env.GRID_ONLY) : null;
    const cases = allGridCases().filter((c) => !only || only.test(c.name));
    const lines: string[] = [];
    const bad: string[] = [];
    for (const c of cases) {
      const r = await judge(c);
      lines.push(r.line);
      if (!r.ok) bad.push(r.line);
    }
    if (process.env.GRID_PRINT) console.log(lines.join('\n') + `\n${cases.length - bad.length} / ${cases.length} cells pass\n` + widenedSummary('grid') + `\narithmetic read on ${arithmeticRead.n} answers\n` + hiddenSummary('grid'));
    if (!only) assert.ok(arithmeticRead.n > 50, 'the arithmetic check read the answers: ' + arithmeticRead.n);
    widened.length = 0;
    assert.deepEqual(bad, [], `${bad.length} of ${cases.length} cells give the wrong answer`);
  });

  it('a generated sweep off the grid: no broken fiber reads as reaching or PASS, every break inside its stated range (off the position only as an honest wide range); no healthy fiber reads as a break', async () => {
    // SWEEP_N=600 for a deeper run; the default keeps the suite quick
    const cases = sweepCases(Number(process.env.SWEEP_N ?? 120), process.env.SWEEP_SEED ? Number(process.env.SWEEP_SEED) : undefined);
    const bad: string[] = [];
    for (const c of cases) {
      const r = await judge(c);
      if (!r.ok) bad.push(r.line);
    }
    if (process.env.GRID_PRINT) console.log(`sweep: ${cases.length - bad.length} / ${cases.length} pass\n` + widenedSummary('sweep') + '\n' + hiddenSummary('sweep'));
    assert.deepEqual(bad, [], `${bad.length} of ${cases.length} generated variants give a wrong answer`);
  });

  // The reviewers' families (test/end-families.ts): every case under END_FAMILY_FULL=1 (npm run test:end-full),
  // every FAMILY_STRIDE-th (default 97) otherwise, so the default suite runs a sample of each.
  describe('the reviewers\' families', { concurrency: 4 }, () => {
    const stride = process.env.END_FAMILY_FULL ? 1 : Number(process.env.FAMILY_STRIDE ?? 97);
    for (const [family, gen] of Object.entries(FAMILIES)) {
      // (an open family runs in the full run only, test/end-families.ts FULL_RUN_ONLY says why)
      if (FULL_RUN_ONLY[family] && !process.env.END_FAMILY_FULL) continue;
      it(`${family}: no broken fiber reads reaches or PASS, every break inside its stated range, no +/- wider than the shot's, no unbroken fiber reads a break the base does not`, async () => {
        const bad: string[] = [];
        let n = 0, i = 0;
        for (const c of gen()) {
          if (i++ % stride !== 0) continue;
          n++;
          const v = await familyViolation(c);
          if (v) bad.push(v);
        }
        if (process.env.END_FAMILY_FULL || process.env.GRID_PRINT) console.log(`family ${family}: ${n} runs, ${bad.length} wrong${bad.length ? '\n  ' + bad.slice(0, 20).join('\n  ') : ''}`);
        assert.ok(n > 0, 'the family ran');
        assert.deepEqual(bad, [], `${bad.length} of ${n} ${family} runs break a property`);
      });
    }
  });

  it('the family gate cases (FAMILY_GATES): each term\'s case holds every family property', async () => {
    const bad: string[] = [];
    for (const g of FAMILY_GATES) {
      let found: FamilyCase | null = null;
      for (const c of FAMILIES[g.family]()) if (c.name === g.name) { found = c; break; }
      assert.ok(found, `the gate case exists: ${g.name}`);
      const v = await familyViolation(found);
      if (v) bad.push(`${g.term}: ${v}`);
    }
    assert.deepEqual(bad, []);
  });

  it('proven fiber past a reflection ends the stretch its tail would hide: the unbroken 10 us fibers past a connector reach', async () => {
    const names = ['10000 ns, 6 dB connector -35 dB, end -60 dB 8.0 W on, all listed, end flag', '10000 ns, 5 dB crack -40 dB, end -45 dB 12.0 W on, end flag only'];
    for (const name of names) {
      let c: FamilyCase | null = null;
      for (const x of FAMILIES.unbroken()) if (x.name === name) { c = x; break; }
      assert.ok(c, 'the case exists: ' + name);
      const store = new TraceStore({ ttlMs: 600000, maxEntries: 4, maxBytes: 4e9, analyze: makeAnalyzer(FAMILY_DEPS), sweepIntervalMs: 0 });
      const ctx = ctxOver(FAMILY_CONFIG, store, FAMILY_DEPS, 'local');
      const st = (await analyzeBytes(ctx, c.bytes(), 'proven.sor')).stored;
      const f = await findFault(ctx, { traceId: st.id, expectedLengthM: c.expectedEndM });
      assert.equal(classOf(f), 'reaches', name);
    }
  });

  it('the proof\'s end is placed at its last window\'s start: the stated position is within one +/- of the break', async () => {
    // (review 12: with the window left on, the position is 1,289 m from the break against a +/- of 1,021 m)
    const name = '10000 ns, 6 dB -35 dB connector at 25000 m, 5 W of fiber, a 1 dB bend 2.5 W before a -45 dB break, table end and expected 8 W past, all listed';
    let c: FamilyCase | null = null;
    for (const x of FAMILIES['a lossy connector, then a loss before the break']()) if (x.name === name) { c = x; break; }
    assert.ok(c && c.breakM !== null, 'the case exists: ' + name);
    const store = new TraceStore({ ttlMs: 600000, maxEntries: 4, maxBytes: 4e9, analyze: makeAnalyzer(FAMILY_DEPS), sweepIntervalMs: 0 });
    const ctx = ctxOver(FAMILY_CONFIG, store, FAMILY_DEPS, 'local');
    const st = (await analyzeBytes(ctx, c.bytes(), 'position.sor')).stored;
    const f = await findFault(ctx, { traceId: st.id, expectedLengthM: c.expectedEndM });
    assert.ok(Math.abs(f.point.displayM - c.breakM!) <= f.point.plusMinusM, `position ${f.point.displayM.toFixed(1)} m, break ${c.breakM!.toFixed(1)} m, +/- ${f.point.plusMinusM.toFixed(1)} m`);
  });

  it('every known row (test/end-known.ts) names a real cell or family run', () => {
    const grid = new Set([...allGridCasesFull(), ...sweepCases(120)].map((c) => c.name));
    for (const n of KNOWN_GRID_ROWS.keys()) assert.ok(grid.has(n), 'no such grid cell or sweep case: ' + n);
    const fam = new Set<string>();
    for (const gen of Object.values(FAMILIES)) for (const c of gen()) if (KNOWN_FAMILY_ROWS.has(c.name)) fam.add(c.name);
    for (const n of KNOWN_FAMILY_ROWS.keys()) assert.ok(fam.has(n), 'no such family run: ' + n);
  });

  it('the cells marked unsure are few and named (the owner decides them)', () => {
    const unsure = allGridCases().filter((c) => c.unsure);
    assert.ok(unsure.length > 0 && unsure.length < 40);
    for (const c of unsure) assert.ok(c.unsure!.length > 20, c.name);
  });
});

/**
 * The family properties (test/end-families.ts), or null: a broken fiber never reads reaches past the allowance
 * (max(2 % of expected, 50 m, one pulse width), plus 2 m) or PASS without reaching (in the strict families,
 * never reaches and never PASS; in the written bumps, only never PASS); the true break lies in a break answer's stated range; no +/- is wider than the
 * shot's own; an unbroken fiber reads break only where a864fd0 does.
 */
const FAMILY_CONFIG = testConfig({});
const FAMILY_DEPS = { parseSor, analyzeTrace, pickFaultEvent };

async function familyViolation(c: FamilyCase): Promise<string | null> {
  // (in process, as the reviewer's judge: a store over the real parser and analysis, no worker pool)
  const store = new TraceStore({ ttlMs: 600000, maxEntries: 4, maxBytes: 4e9, analyze: makeAnalyzer(FAMILY_DEPS), sweepIntervalMs: 0 });
  const ctx = ctxOver(FAMILY_CONFIG, store, FAMILY_DEPS, 'local');
  const st = (await analyzeBytes(ctx, c.bytes(), 'family.sor')).stored;
  const launchM = st.trace.launch.detected && st.trace.launch.xM !== null ? st.trace.launch.xM : 0;
  const f = await findFault(ctx, { traceId: st.id, expectedLengthM: Math.max(1, c.expectedEndM - launchM) });
  const p = f.point, narrow = Math.max(c.W, st.trace.meta.spacingM || 0, 1);
  const cls = classOf(f);
  if (p.plusMinusM > narrow + 0.05) return `${c.name}: +/- ${p.plusMinusM.toFixed(1)} m against the shot's ${narrow.toFixed(1)} m`;
  if (c.breakM === null) return cls === 'break' && !UNBROKEN_BASE_BREAKS.has(c.name) ? `${c.name}: an unbroken fiber reads break at ${p.displayM.toFixed(1)} m` : null;
  const allow = Math.max(0.02 * c.expectedEndM, 50, c.W);
  // a known result the owner accepted (test/end-known.ts): right only while it reads exactly its pin, never PASS
  const pin = KNOWN_FAMILY_ROWS.get(c.name);
  if (pin) {
    const why = knownMismatch(pin, { cls, grade: gradeLabel(f.grade), conf: f.confidence });
    return why ? `${c.name}: ${why}` : null;
  }
  if (cls === 'pass-without-reaching' || ((c.strict || c.noPass || c.writtenReflection) && f.grade?.pass === true)) return `${c.name}: a broken fiber grades PASS`;
  if (c.writtenReflection) return null;
  if (cls === 'reaches' && (c.strict || c.expectedEndM - c.breakM > allow + 2)) return `${c.name}: a broken fiber (break at ${c.breakM.toFixed(1)} m) reads reaches`;
  if (cls === 'break') {
    const lo = (p.rangeNearM ?? p.displayM) - p.plusMinusM - 1, hi = (p.rangeFarM ?? p.displayM) + p.plusMinusM + 1;
    if (c.breakM < lo || c.breakM > hi) return `${c.name}: break at ${p.displayM.toFixed(1)} m, stated range ${lo.toFixed(1)} to ${hi.toFixed(1)} m, true break ${c.breakM.toFixed(1)} m`;
  }
  return null;
}
