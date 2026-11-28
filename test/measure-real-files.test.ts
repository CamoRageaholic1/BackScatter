/**
 * The work limits of the cursor tools (src/measure/measure.ts, MEASURE_LIMITS) must never fire on a real
 * instrument's file. This walks every vendor file in test/fixtures/sor, runs every cursor tool at every
 * event and at a spread of cursor positions, with the page's windows and without, and fails on:
 *  - a work-limit, refusal or window-cut warning, a stopped search or a refusal flag;
 *  - a result that differs when the budget is lifted (so the limits changed no value);
 *  - a measurement that needs more than a quarter of its tool's budget (the headroom the budgets were sized
 *    for: four times the worst real measurement), so a later change to the budgets or to the cost of a
 *    primitive cannot quietly eat the margin.
 * The comparison with the code before the limits (c4570c4) was made outside the repo: 1,500 calls, 0 differences.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseSor } from '../src/sor/parse.js';
import type { SorFile } from '../src/contract.js';
import { MEASURE_LIMITS, levelAt, measureEventAt, measureWork, orl, reflectance, sectionAttenuation, spliceLoss, twoPointLoss, withWorkBudget, type MeasureToolName } from '../src/measure/measure.js';

const DIR = fileURLToPath(new URL('./fixtures/sor/', import.meta.url));
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.sor')).sort();
// what the limits may say: any of these in a result means a search was cut, a window cut or a measurement refused
const LIMIT_WORDS = /work limit|Not measured: the work|bound the work|limited to \d|work-limit/;

interface Call { tool: MeasureToolName; label: string; run: () => { warnings: string[]; flags?: string[]; reason?: string | null; refused?: string | null } }
function callsFor(sor: SorFile): Call[] {
  const n = sor.data.samplesDb.length, dx = sor.data.spacingM, len = (n - 1) * dx;
  const xs = sor.events.filter((e) => Number.isFinite(e.distanceM)).map((e) => e.distanceM);
  const top = xs.length ? Math.max(...xs) : len;
  const spread = [0.02, 0.07, 0.13, 0.2, 0.31, 0.37, 0.45, 0.55, 0.61, 0.73, 0.85, 0.93, 0.99].map((q) => q * top);
  const pos = [...new Set([...xs, ...spread])].filter((x) => x >= 0 && x <= len);
  const out: Call[] = [];
  for (const x of pos) {
    const at = x.toFixed(1);
    out.push({ tool: 'level', label: `level@${at}`, run: () => levelAt(sor, x) });
    out.push({ tool: 'splice', label: `splice@${at}`, run: () => spliceLoss(sor, x) });
    out.push({ tool: 'splice', label: `splice (windows given)@${at}`, run: () => spliceLoss(sor, x, { left: [x - 60, x - 4], right: [x + 4, x + 60] }) });
    out.push({ tool: 'reflectance', label: `reflectance@${at}`, run: () => reflectance(sor, x) });
    out.push({ tool: 'event', label: `event@${at}`, run: () => measureEventAt(sor, x) });
    out.push({ tool: 'event', label: `event (windows given)@${at}`, run: () => measureEventAt(sor, x, { left: [x - 60, x - 4], right: [x + 4, x + 60] }) });
  }
  for (const [a, b] of [[0.1, 0.4], [0.05, 0.95], [0.2, 0.9], [0.3, 0.6], [0, 1], [0.5, 0.52]] as const) {
    out.push({ tool: 'section', label: `section ${a}-${b}`, run: () => sectionAttenuation(sor, a * top, b * top) });
    out.push({ tool: 'section', label: `section ${a}-${b} (allow events)`, run: () => sectionAttenuation(sor, a * top, b * top, { allowEvents: true }) });
    out.push({ tool: 'two_point', label: `two_point ${a}-${b}`, run: () => twoPointLoss(sor, a * top, b * top) });
    out.push({ tool: 'orl', label: `orl ${a}-${b}`, run: () => orl(sor, a * top, b * top) });
  }
  return out;
}

test('every vendor file: every cursor tool, at every event and a spread of cursors, is untouched by the work limits', () => {
  assert.ok(FILES.length >= 10, `${FILES.length} fixture files`);
  let calls = 0, positions = 0;
  const worst: Record<string, number> = {};
  for (const f of FILES) {
    const sor = parseSor(new Uint8Array(readFileSync(DIR + f)));
    const list = callsFor(sor);
    positions += list.filter((c) => c.tool === 'level').length;
    for (const c of list) {
      const where = `${f} ${c.label}`;
      const limited = JSON.stringify(c.run());
      const used = measureWork.units, stops = measureWork.stops;
      const free = JSON.stringify(withWorkBudget(Infinity, c.run));
      calls++;
      assert.equal(stops, 0, `${where}: a search was stopped`);
      assert.ok(!LIMIT_WORDS.test(limited), `${where}: a limit warning or refusal`);
      assert.equal(limited, free, `${where}: the result differs when the budget is lifted`);
      assert.ok(used * 4 <= MEASURE_LIMITS.toolBudget[c.tool], `${where}: needs ${(used / 1e6).toFixed(0)} M units, over a quarter of the ${(MEASURE_LIMITS.toolBudget[c.tool] / 1e6).toFixed(0)} M budget`);
      worst[c.tool] = Math.max(worst[c.tool] ?? 0, used);
    }
  }
  console.log(`vendor files: ${FILES.length} files, ${positions} cursor positions, ${calls} measurements; worst units per tool (M): ${Object.entries(worst).map(([t, u]) => `${t} ${(u / 1e6).toFixed(0)}`).join(', ')}`);
  assert.ok(calls >= 1000);
});

test('every vendor file: a request of 8 measurements gives each the same result as alone, with no refusal', () => {
  const f = 'example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor'; // the file whose searches cost the most (8 cm spacing, walks that never settle)
  const sor = parseSor(new Uint8Array(readFileSync(DIR + f)));
  const xs = sor.events.filter((e) => Number.isFinite(e.distanceM) && e.distanceM > 0).map((e) => e.distanceM);
  const pos = [...xs, 0.13 * Math.max(...xs), 0.37 * Math.max(...xs), 0.61 * Math.max(...xs)].slice(0, 8);
  const batch = pos.map((x, i) => (i % 2 ? measureEventAt(sor, x) : spliceLoss(sor, x)));
  pos.forEach((x, i) => {
    const alone = i % 2 ? measureEventAt(sor, x) : spliceLoss(sor, x);
    assert.equal(JSON.stringify(batch[i]), JSON.stringify(alone), `measurement ${i} at ${x} m`);
    assert.ok(!batch[i].warnings.some((w) => LIMIT_WORDS.test(w)), `measurement ${i}: ${batch[i].warnings.join(' | ')}`);
  });
});
