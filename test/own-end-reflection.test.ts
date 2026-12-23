/**
 * The open end's own reflection is no reflection "in no event list": a slow receiver puts the end a little too late, after it,
 * and healthy fibers read NOT GRADED for it. A connector shortly before the end is still named. Simulated traces only.
 */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace } from '../src/trace/analyze.js';

const lin = (db: number) => 10 ** (db / 5);
/** 10 ns, 600 m of fiber, no event table, an open end with a slow receiver tail; panelM: a connector there. */
function shot(seed: number, panelM?: number): Uint8Array {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const noise = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const bump = (d: number, power: number) => (d < 0 ? 0 : power * (d < 1 ? 1 : Math.max(Math.exp(-(d - 1) / 0.2), 3e-5 * Math.exp((-(d - 1) * 120 * Math.LN10) / 5000))));
  const samplesDb = Array.from({ length: 3600 }, (_, k) => {
    const x = k * 0.25, p = (x < 600 ? lin(-2e-4 * x) : 0) + bump(x - 600, lin(20.88)) + (panelM === undefined ? 0 : bump(x - panelM, lin(20.88)));
    return k < 5 ? -10 : -20 + 5 * Math.log10(Math.abs(p + lin(-10.12) * noise()) + 1e-9);
  });
  return writeSor({ wavelengthNm: 1550, pulseNs: 10, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 0.25, samplesDb, averagingTimeS: 30, events: [] });
}

it('the open end is not named as an unlisted reflection; a connector 20 m before it is', () => {
  for (const seed of [1, 2]) {
    const t = analyzeTrace(parseSor(shot(seed)));
    assert.ok(t.endM !== null && t.endM > 602 && t.endM < 650, `the end reads late: ${t.endM}`);
    assert.equal(t.unlistedReflection ?? null, null, JSON.stringify(t.unlistedReflection));
    const p = analyzeTrace(parseSor(shot(seed, 580)));
    assert.ok(p.unlistedReflection && Math.abs(p.unlistedReflection.xM - 580) < 2, JSON.stringify([p.endM, p.unlistedReflection]));
  }
});
