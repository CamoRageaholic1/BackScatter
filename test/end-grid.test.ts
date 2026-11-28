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
import { allGridCases, sweepCases, type GridCase, type OutcomeClass } from './end-grid-cases.js';
import { endAllowance, pulseWidthOf, unresolvedShortfall } from '../src/trace/continuity.js';
import { testConfig, testCtx } from './service-doubles.js';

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
  const ctx = testCtx({}, defaultDeps(testConfig({})));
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
  // every answer's stated end, shortfall and expected length agree arithmetically within its stated range
  {
    // (in meters, so the numbers parse; the arithmetic is the same in feet)
    const a = await withUnits('m', () => deterministicAsk(ctx, { traceId: st.id, expectedLengthM: Math.max(1, c.expectedEndM - launchM) }));
    const wrong = arithmeticOf(a.answer);
    if (/ short of (the expected length|it)/.test(a.answer)) arithmeticRead.n++;
    if (wrong) { ok = false; got2 += ` (${wrong}: ${a.answer.slice(0, 200)})`; }
  }
  // cannot tell: the words say so too (no PASS, no "reaches", no "no end of the light was found")
  if (ok && got === 'cannot') {
    const a = await deterministicAsk(ctx, { traceId: st.id, expectedLengthM: Math.max(1, c.expectedEndM - launchM) });
    if (/PASS|reaches its expected length|no end of the light was found/.test(a.answer)) { ok = false; got2 = ' (answer: ' + a.answer.slice(0, 160) + ')'; }
    if (f.continuity !== 'cannot_tell') { ok = false; got2 += ' (continuity ' + f.continuity + ')'; }
  }
  let where = '';
  if (f.point.narrowPlusMinusM !== undefined) widened.push({ name: c.name, from: f.point.narrowPlusMinusM, to: f.point.plusMinusM, right: c.atM !== undefined && Math.abs(f.point.displayM - c.atM) <= (c.tolM ?? 50) });
  if (ok && got === 'break' && c.atM !== undefined) {
    const off = Math.abs(f.point.displayM - c.atM);
    where = ` at ${f.point.displayM.toFixed(0)} m +/- ${f.point.plusMinusM.toFixed(0)} (break at ${c.atM.toFixed(0)}, want within ${(c.tolM ?? 50).toFixed(0)})`;
    // the break lies inside the answer's own stated range, always
    const inRange = off <= f.point.plusMinusM + (c.rangeSlackM ?? 0) + 1e-6;
    // off the position: right only as an honest wide range (widened, said in the warnings, less sure)
    const honest = f.point.narrowPlusMinusM !== undefined && f.confidence !== 'high' && f.warnings.some((w) => /apart, against this shot's \+\/-/.test(w));
    ok = inRange && (off <= (c.tolM ?? 50) || (!!c.honestRange && honest));
  }
  if (ok && got === 'break') ok = f.grade?.pass === false && f.continuity === 'break';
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

  it('the cells marked unsure are few and named (the owner decides them)', () => {
    const unsure = allGridCases().filter((c) => c.unsure);
    assert.ok(unsure.length > 0 && unsure.length < 40);
    for (const c of unsure) assert.ok(c.unsure!.length > 20, c.name);
  });
});
