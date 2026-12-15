/**
 * The words of an end the table names apart from where the trace shows the light ending (review 10, R5): the
 * answer gives the light's end and the table's real end marker, and never takes the marker for the light.
 * Input: the review's own, 300 ns, a 3 dB / -20 dB connector three pulse widths before a -20 dB break at
 * 3,000 m, the table's end at 3,137.8 m and the expected length there.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deterministicAsk } from '../src/agent/deterministic.js';
import type { TraceEvent } from '../src/contract.js';
import { BSEngine } from '../src/engine.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { traceToSor } from '../src/trace/analyze.js';
import { testConfig, testCtx } from './service-doubles.js';

describe('the end the table names apart from the light', () => {
  it('gives where the light ends and the table\'s real end marker, and says the trace cannot tell', async () => {
    const W = BSEngine.pulseWidthM(300, BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, 1550));
    const res: any = BSEngine.simulate({ elements: [{ t: 'fiber', len: 3000 - 3 * W }, { t: 'connector', loss: 3, refl: -20 }, { t: 'fiber', len: 3 * W }, { t: 'break', refl: -20 }] }, { lambda: 1550, pulseNs: 300, rangeM: 20000, avgSec: 30, seed: 11 });
    res.timestamp = 1700000000;
    const table = [{ xM: 0, type: 'front', reflDb: -50 }, { xM: 3137.8, type: 'end', reflDb: -20 }].map((e, i) => ({ id: 'e' + i, source: 'sor', index: i, saturated: false, attBeforeDbPerKm: null, flags: [], lossDb: null, ...e })) as TraceEvent[];
    const ctx = testCtx({ DEFAULT_UNITS: 'm' }, defaultDeps(testConfig({ DEFAULT_UNITS: 'm' })));
    const st = (await analyzeBytes(ctx, traceToSor(res, table), 'r5.sor')).stored;
    const a: any = await deterministicAsk(ctx, { traceId: st.id, expectedLengthM: 3137.8 });
    const text: string = a.answer;
    assert.match(text, /^The light ends at a reflection at 3,0\d\d\.\d m \(\+\/- 30\.6 m\) \(the event table's end is at 3,137\.8 m\)/, text);
    assert.match(text, /cannot show whether the fiber goes on to its expected length \(3,137\.8 m\) or breaks before it/);
    assert.doesNotMatch(text, /No break found/);
  });
});
