/**
 * Multimode (850 / 1300 nm) support: the fiber tables, simulated OM4 / OM1 traces through
 * simulate -> traceToSor -> parseSor -> analyzeTrace, the IOR warning on multimode traces, and one pass
 * through the REST service. Every trace here is fictional.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TraceEvent } from '../src/contract.js';
import { BSEngine } from '../src/engine.js';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import {
  atLambda, engineFiberParams, fiberClassOf, fiberTypeKey, FT_M, MISMATCH_PREFIX, MM_OTDR_BSC_DB, MULTIMODE_FIBER, pickGroupIndex, wavelengthClass,
} from '../src/trace/fiber.js';
import { parseSor } from '../src/sor/parse.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeTrace, MM850_MAX_ATT_DBKM, pickFaultEvent, traceToSor } from '../src/trace/analyze.js';
import { KEY, multipart } from './service-doubles.js';

const EM_DASH = String.fromCharCode(0x2014);
const near = (list: TraceEvent[], x: number, tol: number) => list.filter((e) => Math.abs(e.xM - x) <= tol).sort((a, b) => Math.abs(a.xM - x) - Math.abs(b.xM - x))[0];

// ───────────────────────── tables

test('fiber tables: multimode types and classes; values never extrapolated between singlemode and multimode wavelengths', () => {
  for (const [text, key] of [['OM4', 'OM4'], ['om3', 'OM3'], ['OM-1', 'OM1'], ['ClearCurve OM5 wide band', 'OM5'], ['50/125 OM2', 'OM2'], ['62.5/125', 'MM625'], ['50/125 um', 'MM50'],
    ['G.651.1', 'MM50'], ['multimode', 'MM'], ['G.652.D', 'G652D'], ['ITU-T G.657.A1', 'G657A1'], ['12.7 mm OD loose tube', null], ['SMF-28e+', null]] as const) {
    assert.equal(fiberTypeKey(text), key, text);
  }
  assert.equal(fiberClassOf('OM4'), 'multimode');
  assert.equal(fiberClassOf('G652D'), 'singlemode');
  assert.equal(fiberClassOf('SMF-28e+'), 'singlemode');
  assert.equal(fiberClassOf('OS2'), 'singlemode');
  assert.equal(fiberClassOf('unknown', 'ADSS 144ct, 12.7 mm OD'), null, 'millimetres are not multimode');
  assert.equal(fiberClassOf('unknown', 'Riser 12ct OM3 50/125'), 'multimode', 'the spec text decides when the type does not');
  for (const [l, c] of [[850, 'multimode'], [1300, 'multimode'], [1310, 'singlemode'], [1550, 'singlemode'], [1625, 'singlemode'], [1650, 'singlemode']] as const) assert.equal(wavelengthClass(l), c, String(l));

  // the data sheet group index, with the data sheet named in the source
  const om4 = pickGroupIndex(undefined, 'OM4', 850, 'the cable');
  assert.equal(om4.n, 1.482);
  assert.match(om4.source, /OM4, 50\/125 multimode.*PI1468/);
  assert.equal(pickGroupIndex(undefined, 'OM4', 1300, 'the cable').n, 1.477);
  assert.equal(pickGroupIndex(undefined, 'OM1', 850, 'the cable').n, 1.496);
  assert.equal(pickGroupIndex(undefined, 'OM1', 1300, 'the cable').n, 1.491);
  assert.equal(pickGroupIndex(undefined, 'OM5', 850, 'the cable').n, 1.482);
  assert.equal(pickGroupIndex({ 850: 1.4815, 1300: 1.4765 }, 'OM3', 850, 'the cable').source, 'cable spec');
  // an unrecognized fiber type at 850 nm: 50/125 multimode, said so (not G.652.D extrapolated to 1.4665)
  const unk = pickGroupIndex(undefined, 'unknown', 850, 'the cable');
  assert.equal(unk.n, 1.482);
  assert.match(unk.warning ?? '', /multimode wavelength/);
  // a singlemode table read at 850 nm: the 1310 nm value as is, never extrapolated below 1310
  const sm850 = pickGroupIndex(undefined, 'G652D', 850, 'the cable');
  assert.equal(sm850.n, 1.4676);
  assert.match(sm850.warning ?? '', /at 1310 nm/);
  assert.equal(pickGroupIndex({ 850: 1.482, 1300: 1.477 }, 'OM4', 1550, 'the cable').n, 1.477, 'a multimode spec read at 1550 nm: the 1300 nm value');
  // singlemode reads are unchanged
  assert.equal(pickGroupIndex(undefined, 'G652D', 1550, 'the cable').n, 1.4682);
  assert.equal(pickGroupIndex(undefined, 'G657A1', 1625, 'the cable').n, 1.4683);
  const spec = { 1310: 1.4677, 1550: 1.4682 };
  assert.equal(pickGroupIndex(spec, 'G652D', 1625, 'the cable').n, atLambda(spec, 1625)!.value, 'singlemode spec extrapolation as before');
  assert.equal(pickGroupIndex(undefined, 'weird', 1550, 'the cable').source, 'typical G.652.D (fiber type not recognized)');

  const p = engineFiberParams('OM4')!;
  assert.deepEqual(p, { att: { 850: 2.3, 1300: 0.6 }, bs: { 850: -68, 1300: -76 }, n: { 850: 1.482, 1300: 1.477 } });
  assert.equal(engineFiberParams('G652D'), null, 'singlemode types use the engine table');
  assert.deepEqual(engineFiberParams('OM1')!.att, { 850: 2.9, 1300: 0.6 });
});

// ───────────────────────── simulated multimode traces

const OM4 = engineFiberParams('OM4')!;
const OM1 = engineFiberParams('OM1')!;
type Fp = typeof OM4;
const fib = (len: number, p: Fp) => ({ t: 'fiber', len, ...p });

/** Simulate at a multimode wavelength, write a .sor, parse and analyze it. ior defaults to the fiber's true group index. */
function shoot(elements: unknown[], lambda: 850 | 1300, p: Fp, o: { pulseNs?: number; rangeM?: number; ior?: number; general?: Record<string, string> } = {}) {
  const ior = o.ior ?? p.n[lambda];
  const res = BSEngine.simulate({ elements }, { lambda, pulseNs: o.pulseNs ?? 10, rangeM: o.rangeM ?? 1000, avgSec: 30, seed: 7, ior, bsc: MM_OTDR_BSC_DB[lambda] });
  res.timestamp = 1700000000;
  const bytes = traceToSor(res, undefined, o.general);
  const sor = parseSor(bytes);
  const t = analyzeTrace(sor, { fileName: `mm-${lambda}.sor` });
  return { res, bytes, sor, t, W: res.pulseWidthM as number };
}

test('850 nm and 1300 nm on a 300 m OM4 run: the 0.5 dB connector and the 0.3 dB splice read at the right place and size', () => {
  // front -> 80 m -> connector 0.5 dB (-45 dB) -> 120 m -> splice 0.3 dB -> 100 m -> open end
  const link = [fib(80, OM4), { t: 'connector', loss: 0.5, refl: -45 }, fib(120, OM4), { t: 'splice', loss: 0.3 }, fib(100, OM4), { t: 'end', refl: -14.7 }];
  for (const lambda of [850, 1300] as const) {
    const { sor, t, W, res } = shoot(link, lambda, OM4);
    const tol = Math.max(W, 1);
    assert.equal(sor.general.wavelengthNm, lambda);
    assert.equal(sor.general.fiberType, 651, 'written as ITU-T G.651 multimode');
    assert.equal(sor.fixed.backscatterCoefDb, MM_OTDR_BSC_DB[lambda]);
    assert.equal(t.meta.ior, OM4.n[lambda]);
    // the independent analysis (engine events) and the merged list, each within tolerance of the truth
    for (const list of [t.engineEvents, t.events]) {
      const c = near(list, 80, tol);
      assert.ok(c && c.type === 'reflective', `${lambda}: connector near 80 m`);
      assert.ok(Math.abs(c.lossDb! - 0.5) <= 0.1, `${lambda}: connector loss ${c.lossDb}`);
      assert.ok(c.reflDb !== null && Math.abs(c.reflDb + 45) <= 2, `${lambda}: connector reflectance ${c.reflDb}`);
      const s = near(list, 200, tol);
      assert.ok(s && s.type === 'nonreflective', `${lambda}: splice near 200 m`);
      assert.ok(Math.abs(s.lossDb! - 0.3) <= 0.1, `${lambda}: splice loss ${s.lossDb}`);
    }
    assert.ok(t.events.filter((e) => e.source === 'sor' && e.type !== 'front').every((e) => e.flags.includes('confirmed-by-engine')), `${lambda}: every OTDR event confirmed`);
    assert.ok(t.endM !== null && Math.abs(t.endM - 300) <= tol, `${lambda}: end ${t.endM}`);
    const att = near(t.events, 200, tol)!.attBeforeDbPerKm!;
    assert.ok(Math.abs(att - OM4.att[lambda]) <= 0.3, `${lambda}: section attenuation ${att} dB/km`);
    // a multimode backscatter coefficient is not "corrected" to a singlemode one; the IOR is not questioned
    assert.ok(!t.warnings.some((w) => /backscatter coefficient|IOR/.test(w)), `${lambda}: ${t.warnings.join(' | ')}`);
    assert.ok(t.warnings.every((w) => !w.includes(EM_DASH)));
    // bend advice: the multimode pair
    const p = pickFaultEvent(t, { expectedEndM: 300 });
    assert.ok(Math.abs(p.event.xM - 200) <= tol, `${lambda}: the largest event relative to its limit is the splice`);
    if (lambda === 850) assert.match(p.why, /more at 1300 nm than at 850 nm/);
    assert.ok(!/1310|1550|1625/.test(p.why), `${lambda}: no singlemode wavelengths in the advice: ${p.why}`);
    assert.equal(res.settings.lambda, lambda);
  }
});

test('OM1 at 850 nm with 3.4 dB/km (under the 3.5 dB/km cabled limit): the splice is still found and confirmed', () => {
  const hot = { ...OM1, att: { 850: 3.4, 1300: 0.6 } };
  const link = [fib(80, hot), { t: 'connector', loss: 0.5, refl: -45 }, fib(120, hot), { t: 'splice', loss: 0.3 }, fib(1800, hot), { t: 'end', refl: -14.7 }];
  const { t, W, sor } = shoot(link, 850, hot, { pulseNs: 30, rangeM: 5000 });
  assert.ok(MM850_MAX_ATT_DBKM > 3.5);
  const s = near(t.events, 200, Math.max(2 * W, 3));
  assert.ok(s && Math.abs(s.lossDb! - 0.3) <= 0.1, 'splice at 200 m: ' + JSON.stringify(s));
  assert.ok(sor.events.some((e) => Math.abs(e.distanceM - 200) < 3), 'the simulated OTDR table lists it too');
  assert.ok(s.flags.includes('confirmed-by-engine'));
  assert.ok(Math.abs(s.attBeforeDbPerKm! - 3.4) <= 0.3, 'section attenuation reported: ' + s.attBeforeDbPerKm);
  assert.ok(t.endM !== null && Math.abs(t.endM - 2000) <= 2 * W);
});

test('a multimode trace with an implausible backscatter coefficient is corrected to the multimode default, not the singlemode one', () => {
  const link = [fib(80, OM4), { t: 'connector', loss: 0.5, refl: -45 }, fib(220, OM4), { t: 'end', refl: -14.7 }];
  const res = BSEngine.simulate({ elements: link }, { lambda: 850, pulseNs: 10, rangeM: 1000, avgSec: 30, seed: 3, ior: 1.482, bsc: -50 });
  const t = analyzeTrace(parseSor(traceToSor(res)));
  const w = t.warnings.find((x) => /backscatter coefficient/.test(x)) ?? '';
  assert.match(w, /outside the usual -60 to -83 dB for multimode fiber \(about -68\.0 dB for this fiber at 850 nm\)/);
});

// ───────────────────────── through the service

const SPLICE_M = 650 * 1.01 * FT_M;
const END_M = 930 * 1.01 * FT_M;
const LAUNCH_M = 100;
/** 100 m OM4 launch cable, a 0.5 dB connector at the MDF FDP, a 0.3 dB splice, the open IDF end (fictional campus run). */
const campusLink = () => [fib(LAUNCH_M, OM4), { t: 'connector', loss: 0.5, refl: -45 }, fib(SPLICE_M, OM4), { t: 'splice', loss: 0.3 }, fib(END_M - SPLICE_M, OM4), { t: 'end', refl: -14.7 }];

test('an 850 nm trace with a singlemode IOR on the unit reads long, and the analysis says so', () => {
  const a = shoot(campusLink(), 850, OM4, { ior: 1.4682 });
  assert.ok(a.t.warnings.some((w) => /singlemode value or the unit's default/.test(w) && /0\.9% to 1\.9% long/.test(w)), a.t.warnings.join(' | '));
  const splice850 = a.t.events.find((e) => e.source === 'sor' && e.type === 'nonreflective')!;
  assert.ok(Math.abs(splice850.xM - (LAUNCH_M + SPLICE_M) * 1.482 / 1.4682) <= a.W, 'display distance is the fiber distance x 1.482 / 1.4682');
  const b = shoot(campusLink(), 1300, OM4);
  assert.ok(!b.t.warnings.some((w) => /IOR/.test(w)));
  assert.ok(!a.t.warnings.some((w) => w.includes(EM_DASH)));
});

test('service: an 850 nm .sor uploaded and asked; the finding is along the fiber, past the launch cable', async () => {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent' });
  const app = await buildApp({ config, deps: defaultDeps(config), logger: false });
  try {
    const auth = { authorization: `Bearer ${KEY}` };
    // (IOR 1.46000: the Yokogawa AQ7280 preset at every wavelength, 850 nm included)
    const { bytes } = shoot(campusLink(), 850, OM4, { ior: 1.46, general: { cableId: 'MM-12', fiberId: '3', locationA: 'MDF', locationB: 'IDF' } });
    const up = multipart({}, { name: 'mm-850.sor', data: bytes });
    const tr = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, ...up.headers }, payload: up.body });
    assert.equal(tr.statusCode, 201, tr.body);
    const trace = tr.json();
    assert.ok(trace.trace.warnings.some((w: string) => /1\.4600 at 850 nm, a singlemode value or the unit's default/.test(w)), trace.trace.warnings.join(' | '));
    const splice = trace.trace.events.find((e: TraceEvent) => e.source === 'sor' && e.type === 'nonreflective');
    assert.ok(splice, 'splice event');
    const r = await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: trace.id, note: '' } });
    assert.equal(r.statusCode, 200, r.body);
    const f = r.json().finding;
    assert.ok(f && typeof f.past_launch_m === 'number' && typeof f.display_m === 'number');
    assert.ok(Math.abs(f.display_m - f.past_launch_m - f.launch_m) < 0.2, 'past launch = display - launch');
    assert.ok(!r.body.includes(EM_DASH));
  } finally {
    await app.close();
  }
});

test('multimode data table carries its sources', () => {
  for (const [k, f] of Object.entries(MULTIMODE_FIBER)) {
    assert.ok(/Corning/.test(f.source), k);
    assert.ok(f.n[850] > f.n[1300] && f.n[1300] > 1.47 && f.n[850] < 1.5, k);
  }
});
