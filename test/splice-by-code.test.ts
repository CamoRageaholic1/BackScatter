// An event the OTDR codes non-reflective is a splice, also when the file carries a reflectance number for it: many units write one for
// every event (-64.8, -80, -81 dB). Read as a reflection it was held to the connector limit, 0.75 dB in place of 0.30, and a splice of
// 0.46 dB passed. All fibers here are simulated.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { simShot } from '../src/multi/sim.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes, setEventLabel } from '../src/tools/service.js';
import { cable, compareTraces, gradeTrace } from '../src/tools/workbench.js';
import { callTool } from '../src/tools/defs.js';
import { findFault } from '../src/tools/finding.js';
import { withUnits } from '../src/units.js';
import { testConfig, testCtx } from './service-doubles.js';

const LEN = 12000, AT = 6000;
interface Shot { loss: number; refl: number | null; code?: 'nonreflective' | 'reflective'; peak?: number; pulseNs?: number; seed?: number; fiberId?: string; /** the peak is cut off this far (dB) over the fiber, as at the top of the format's scale */ cutDb?: number }
/** 12 km with one event at 6 km. `refl` and `code`: what the OTDR's list says of it; `peak`: the reflection that is really there. */
function shot(o: Shot): Uint8Array {
  const pulseNs = o.pulseNs ?? 100;
  const joint = o.peak !== undefined ? { t: 'connector', loss: o.loss, refl: o.peak } : { t: 'splice', loss: o.loss };
  const q: any = simShot({ elements: [{ t: 'fiber', len: AT }, joint, { t: 'fiber', len: LEN - AT }, { t: 'end', refl: -14.7 }] } as never, { lambda: 1550, pulseNs, seed: o.seed ?? 3, avgSec: 60 }).sor.data;
  const i = Math.round(AT / q.spacingM), top = o.cutDb === undefined ? Infinity : q.samplesDb[i - 20] + o.cutDb;
  const samplesDb = Array.from(q.samplesDb as ArrayLike<number>, (v, j) => (Math.abs(j - i) < 200 ? Math.min(v, top) : v));
  return writeSor({
    wavelengthNm: 1550, pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: q.spacingM, samplesDb, averagingTimeS: 60, general: { cableId: 'NF-1', fiberId: o.fiberId ?? '1' },
    events: [
      { distanceM: AT, spliceLossDb: o.loss, reflectanceDb: o.refl, slopeDbPerKm: 0.2, isEnd: false, kind: o.code ?? 'nonreflective' },
      { distanceM: LEN, spliceLossDb: 0, reflectanceDb: -14.7, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' },
    ],
  } as never);
}
const word = (g: any) => (g.notGraded ? 'NOT GRADED' : g.pass ? 'PASS' : 'FAIL');
async function open(o: Shot) {
  const ctx = testCtx({}, defaultDeps(testConfig({}))), { stored } = await analyzeBytes(ctx, shot(o), 'x.sor');
  const e = stored.trace.events.find((x) => x.source === 'sor' && Math.abs(x.xM - AT) < 15)!;
  return { ctx, id: stored.id, e, grade: async (len?: number) => (await gradeTrace(ctx, stored.id, len ? { expected_length_m: len } : {})).grade };
}
const WAY_OUT = /If this is a connector \(an angled one can show no reflection\), label it Connector \/ patch: then up to 0\.75 dB is allowed\./;

describe('an event coded non-reflective with a placeholder for its reflectance', () => {
  for (const refl of [-60, -64.8, -80, -81]) for (const loss of [0.46, 0.7]) it(`${loss} dB with ${refl} dB in the list: a splice over its limit, and the reason names the way out`, () => withUnits('m', async () => {
    const f = await open({ loss, refl });
    for (const len of [undefined, LEN]) {
      const g = await f.grade(len);
      assert.equal(word(g), 'FAIL', g.summary);
      assert.equal(g.events.find((x) => x.eventId === f.e.id)!.gradedAs, 'splice');
      assert.match(g.reasons.join(' '), /over the 0\.30 dB splice limit/);
      assert.match(g.reasons.join(' '), WAY_OUT);
      assert.equal(g.budget!.connectors, 0, 'the allowed total loss counts it as a splice');
      assert.equal(g.budget!.splices, 1);
    }
    assert.match(JSON.stringify(await findFault(f.ctx, { traceId: f.id } as never)), /splice limit/);
  }));
  it('within the splice limit it passes', async () => {
    assert.equal(word(await (await open({ loss: 0.2, refl: -81 })).grade(LEN)), 'PASS');
  });
  it('a label wins: Connector / patch passes at 0.5 dB and fails at 0.8, splice fails at 0.5', async () => {
    for (const [loss, role, want] of [[0.5, 'patch', 'PASS'], [0.8, 'patch', 'FAIL'], [0.5, 'splice', 'FAIL']] as Array<[number, 'patch' | 'splice', string]>) {
      const f = await open({ loss, refl: -81 });
      await setEventLabel(f.ctx, f.id, f.e.id, role);
      const g = await f.grade(LEN);
      assert.equal(word(g), want, `${loss} ${role}: ${g.summary}`);
      assert.doesNotMatch(g.reasons.join(' '), WAY_OUT);
    }
  });
  it('no way out is offered over the connector limit, or for an event of 0.8 dB', async () => {
    const g = await (await open({ loss: 0.8, refl: -81 })).grade(LEN);
    assert.equal(word(g), 'FAIL');
    assert.doesNotMatch(g.reasons.join(' '), WAY_OUT);
  });
  it('the cable list holds it to the splice limit too: two fibers with 0.6 dB at one place are damage there', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({}))), ids: string[] = [];
    for (const [i, loss] of [0.6, 0.6, 0.05].entries()) ids.push((await analyzeBytes(ctx, shot({ loss, refl: -81, seed: i + 1, fiberId: String(i + 1) }), `${i}.sor`)).stored.id);
    const c = await cable(ctx, { trace_ids: ids, expected_length_m: LEN });
    assert.deepEqual(c.summary.clusters.map((k) => [k.kind, k.fiberCount]), [['damage', 2]]);
  });
  it('the baseline compares no placeholders: -81 then and -64 now is no stronger reflection', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const a = (await analyzeBytes(ctx, shot({ loss: 0.1, refl: -81, seed: 1 }), 'a.sor')).stored.id, b = (await analyzeBytes(ctx, shot({ loss: 0.1, refl: -62, seed: 2 }), 'b.sor')).stored.id;
    assert.doesNotMatch(JSON.stringify(await compareTraces(ctx, 'baseline', a, b)), /reflectance-changed|became-reflective/);
  });
});

describe('the code says non-reflective, the number says a reflection (above -60 dB)', () => {
  it('the samples show it: a connector', async () => {
    const f = await open({ loss: 0.5, refl: -45, peak: -45 }), g = await f.grade(LEN);
    assert.equal(g.events.find((x) => x.eventId === f.e.id)!.gradedAs, 'connector');
    assert.equal(word(g), 'PASS', g.summary);
  });
  it('a peak no higher than the event\'s own loss is hidden by it: not proven absent, so not graded and no FAIL', async () => {
    for (const loss of [0.46, 0.7]) for (const seed of [1, 2]) {
      const g = await (await open({ loss, refl: -58, peak: -58, pulseNs: 1000, seed })).grade(LEN);
      assert.equal(word(g), 'NOT GRADED', `${loss}: ${g.summary}`);
    }
  });
  it('a clear peak, but cut off at less than half the claimed height: a reflection is there, so no FAIL as a splice', async () => {
    for (const pulseNs of [30, 100]) for (const loss of [0.4, 0.63]) {
      const g = await (await open({ loss, refl: -42, peak: -42, pulseNs, cutDb: 3 })).grade(LEN);
      assert.equal(word(g), 'NOT GRADED', `${pulseNs} ns, ${loss}: ${g.summary}`);
    }
  });
  it('the samples show that there is none: a splice', async () => {
    const g = await (await open({ loss: 0.5, refl: -45 })).grade(LEN);
    assert.equal(word(g), 'FAIL', g.summary);
    assert.match(g.reasons.join(' '), WAY_OUT);
  });
  it('the samples cannot tell: over 0.30 and up to 0.75 dB is not graded, with the reason, and never a PASS', () => withUnits('m', async () => {
    for (const loss of [0.35, 0.5, 0.7]) {
      const f = await open({ loss, refl: -59, pulseNs: 3000 }), g = await f.grade(LEN);
      assert.equal(word(g), 'NOT GRADED', `${loss}: ${g.summary}`);
      assert.match(g.reasons[0], /this file does not say which it is: the OTDR calls it non-reflective but gives a reflectance/);
      await setEventLabel(f.ctx, f.id, f.e.id, 'splice');
      assert.equal(word(await f.grade(LEN)), 'FAIL');
      await setEventLabel(f.ctx, f.id, f.e.id, 'patch');
      assert.equal(word(await f.grade(LEN)), 'PASS');
    }
    assert.equal(word(await (await open({ loss: 0.2, refl: -59, pulseNs: 3000 })).grade(LEN)), 'PASS');
    assert.equal(word(await (await open({ loss: 0.9, refl: -59, pulseNs: 3000 })).grade(LEN)), 'FAIL');
  }));
});

it('an event coded reflective stays a connector, whatever its number', async () => {
  for (const refl of [-45, -65]) {
    const f = await open({ loss: 0.5, refl, code: 'reflective', peak: -45 }), g = await f.grade(LEN);
    assert.equal(word(g), 'PASS', g.summary);
  }
});

it('the MCP grade_trace tool gives the reasons whole: an unclear event, and a splice over its limit, each with what to do about it', async () => {
  const mcp = async (f: Awaited<ReturnType<typeof open>>) => { const r = await callTool('grade_trace', { trace_id: f.id, units: 'm' }, f.ctx, 'mcp'); assert.ok(r.ok, JSON.stringify(r)); return r.output.data as any; };
  const unclear = await open({ loss: 0.5, refl: -58, peak: -58, pulseNs: 1000, seed: 1 }), long = (await withUnits('m', () => unclear.grade())).reasons.find((r) => /does not say which it is/.test(r))!;
  assert.ok(long.length > 240 && long.endsWith('Label it as a splice or as a connector; the fiber is not graded without it.'), long);
  assert.ok((await mcp(unclear)).reasons.includes(long));
  const splice = await mcp(await open({ loss: 0.46, refl: -81 }));
  assert.match(splice.reasons.join(' '), WAY_OUT);
  assert.match(splice.failed_checks.map((c: any) => c.why).join(' '), WAY_OUT);
});
