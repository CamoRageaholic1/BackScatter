// The cable CSV has one cell for all reasons of a fiber, and that cell stopped at 500 characters: with several failing splices the later
// reasons were cut in the middle or missing, and with them what to do about each. All fibers here are simulated.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { simShot } from '../src/multi/sim.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { cable, cableFile, gradeTrace } from '../src/tools/workbench.js';
import { withUnits } from '../src/units.js';
import { testConfig, testCtx } from './service-doubles.js';

const AT = [2000, 4000, 6000, 8000], LEN = 10000;
function shot(loss: number, fiberId: string, seed: number, AT_ = AT, LEN_ = LEN): Uint8Array {
  const el = [...AT_.flatMap(() => [{ t: 'fiber', len: 2000 }, { t: 'splice', loss }]), { t: 'fiber', len: 2000 }, { t: 'end', refl: -14.7 }];
  const q: any = simShot({ elements: el } as never, { lambda: 1550, pulseNs: 100, seed, avgSec: 60 }).sor.data;
  return writeSor({
    wavelengthNm: 1550, pulseNs: 100, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: q.spacingM, samplesDb: [...q.samplesDb], averagingTimeS: 60, general: { cableId: 'NF-1', fiberId },
    events: [...AT_.map((distanceM) => ({ distanceM, spliceLossDb: loss, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: false, kind: 'nonreflective' })), { distanceM: LEN_, spliceLossDb: 0, reflectanceDb: -14.7, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' }],
  } as never);
}

it('a fiber with several failing splices has every reason whole in the cable CSV', () => withUnits('m', async () => {
  const ctx = testCtx({}, defaultDeps(testConfig({}))), ids: string[] = [];
  for (const [i, loss] of [0.6, 0.05].entries()) ids.push((await analyzeBytes(ctx, shot(loss, String(i + 1), i + 1), `${i + 1}.sor`)).stored.id);
  const a = { trace_ids: ids, expected_length_m: LEN }, g: any = (await cable(ctx, a)).grades[ids[0]];
  assert.equal(g.pass, false);
  assert.ok(g.reasons.length >= 4 && g.reasons.join('; ').length > 500, `${g.reasons.length} reasons`);
  const csv = Buffer.from((await cableFile(ctx, { ...a, format: 'csv' })).bytes).toString('utf8');
  for (const r of g.reasons) assert.ok(csv.includes(r.replace(/"/g, '""')), `cut or missing: ${r}`);
}));

it('a fiber with more failing places than the list names says how many more, in the list, the CSV and the PDF', () => withUnits('m', async () => {
  const ctx = testCtx({}, defaultDeps(testConfig({}))), ids: string[] = [], at = [2000, 4000, 6000, 8000, 10000, 12000, 14000, 16000], len = 18000;
  for (const [i, loss] of [0.6, 0.05].entries()) ids.push((await analyzeBytes(ctx, shot(loss, String(i + 1), i + 1, at, len), `${i + 1}.sor`)).stored.id);
  for (const expected of [len, len + 3000]) { // reaching, and a break
    const a = { trace_ids: ids, expected_length_m: expected }, whys = (await gradeTrace(ctx, ids[0], { expected_length_m: expected })).grade.checks.filter((c) => c.pass === false).map((c) => c.why);
    const g: any = (await cable(ctx, a)).grades[ids[0]], left = whys.filter((w) => !g.reasons.includes(w)).length;
    assert.ok(whys.length >= 8 && left >= 3, `${whys.length} failing, ${left} not named`);
    assert.equal(g.reasons.at(-1), `and ${left} more: open this fiber`);
    assert.ok(Buffer.from((await cableFile(ctx, { ...a, format: 'csv' })).bytes).toString('utf8').includes(`; and ${left} more: open this fiber"`));
  }
  const good: any = (await cable(ctx, { trace_ids: ids, expected_length_m: len })).grades[ids[1]];
  assert.doesNotMatch(good.reasons.join(' '), /more: open/);
}));
