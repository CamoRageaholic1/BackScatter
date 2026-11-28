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
import { defaultDeps } from '../src/tools/deps.js';
import { findFault, type FaultFinding } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { allGridCases, type GridCase, type OutcomeClass } from './end-grid-cases.js';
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
  let ok = got === c.must;
  let where = '';
  if (ok && c.must === 'break' && c.atM !== undefined) {
    const off = Math.abs(f.point.displayM - c.atM);
    where = ` at ${f.point.displayM.toFixed(0)} m (want ${c.atM.toFixed(0)} +/- ${(c.tolM ?? 50).toFixed(0)})`;
    ok = off <= (c.tolM ?? 50);
  }
  if (ok && got === 'break') ok = f.grade?.pass === false;
  return { got, ok, line: `${ok ? 'ok  ' : 'FAIL'} ${c.name.padEnd(86)} must ${c.must.padEnd(7)} got ${got}${where} (conf ${f.confidence})` };
}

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
    if (process.env.GRID_PRINT) console.log(lines.join('\n') + `\n${cases.length - bad.length} / ${cases.length} cells pass`);
    assert.deepEqual(bad, [], `${bad.length} of ${cases.length} cells give the wrong answer`);
  });

  it('the cells marked unsure are few and named (the owner decides them)', () => {
    const unsure = allGridCases().filter((c) => c.unsure);
    assert.ok(unsure.length > 0 && unsure.length < 40);
    for (const c of unsure) assert.ok(c.unsure!.length > 20, c.name);
  });
});
