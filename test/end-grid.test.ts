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
import { defaultDeps } from '../src/tools/deps.js';
import { findFault, type FaultFinding } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { allGridCases, sweepCases, type GridCase, type OutcomeClass } from './end-grid-cases.js';
import { testConfig, testCtx } from './service-doubles.js';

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
  let got2 = '';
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
    const cases = allGridCases();
    const lines: string[] = [];
    const bad: string[] = [];
    for (const c of cases) {
      const r = await judge(c);
      lines.push(r.line);
      if (!r.ok) bad.push(r.line);
    }
    if (process.env.GRID_PRINT) console.log(lines.join('\n') + `\n${cases.length - bad.length} / ${cases.length} cells pass\n` + widenedSummary('grid'));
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
    if (process.env.GRID_PRINT) console.log(`sweep: ${cases.length - bad.length} / ${cases.length} pass\n` + widenedSummary('sweep'));
    assert.deepEqual(bad, [], `${bad.length} of ${cases.length} generated variants give a wrong answer`);
  });

  it('the cells marked unsure are few and named (the owner decides them)', () => {
    const unsure = allGridCases().filter((c) => c.unsure);
    assert.ok(unsure.length > 0 && unsure.length < 40);
    for (const c of unsure) assert.ok(c.unsure!.length > 20, c.name);
  });
});
