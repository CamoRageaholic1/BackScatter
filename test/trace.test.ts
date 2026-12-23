/**
 * Trace analysis tests: analyzeTrace on every real fixture (the OTDR's own events vs the
 * independent Backscatter engine analysis), vendor quirks, launch / end / ghost logic, the fault
 * pick, and traceToSor round trips on Backscatter scenario simulations.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { parseSor, SorParseError } from '../src/sor/parse.js';
import { analyzeTrace, pickFaultEvent, traceToSor, type Agreement } from '../src/trace/analyze.js';
import { continuityOf } from '../src/trace/continuity.js';
import { BSEngine, BSRoute, BS_SCENARIOS } from '../src/engine.js';
import type { AnalyzedTrace, TraceEvent } from '../src/contract.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIX = join(here, 'fixtures', 'sor');
const files = readdirSync(FIX).filter((f) => f.endsWith('.sor')).sort();
const load = (f: string) => parseSor(new Uint8Array(readFileSync(join(FIX, f))));
const cache = new Map<string, AnalyzedTrace & { agreement?: Agreement }>();
const analyzed = (f: string) => { if (!cache.has(f)) cache.set(f, analyzeTrace(load(f), { fileName: f })); return cache.get(f)!; };
const W = (t: AnalyzedTrace) => BSEngine.pulseWidthM(t.meta.pulseNs, t.meta.ior);
const near = (list: TraceEvent[], x: number, tol: number, pred?: (e: TraceEvent) => boolean) => list.filter((e) => Math.abs(e.xM - x) <= tol && (!pred || pred(e)));

test('analyzeTrace on every real fixture: no throw, sane output, end agrees with the OTDR', () => {
  const rows: string[] = [];
  let conf = 0, comp = 0;
  for (const f of files) {
    const t0 = Date.now();
    const t = analyzed(f);
    const ms = Date.now() - t0;
    const w = W(t);
    const tol = Math.max(3 * w, 25, 3 * t.meta.spacingM);
    assert.ok(t.events.length >= t.sorEvents.length, f + ': merged list keeps every OTDR event');
    assert.ok(t.events.every((e, i) => i === 0 || e.xM >= t.events[i - 1].xM), f + ': merged list ordered by distance');
    for (const e of t.events) assert.ok(Number.isFinite(e.xM) && typeof e.id === 'string' && Array.isArray(e.flags), f + ': event shape');
    assert.ok(t.noiseFloorDb !== null && Number.isFinite(t.noiseFloorDb), f + ': noise floor');
    assert.ok(t.warnings.every((s) => s.indexOf('\u2014') < 0), f + ': no em dashes in warnings');
    const sorEnd = t.sorEvents.find((e) => e.flags.includes('otdr-end-marker') || (e.type === 'end'));
    const engEnd = t.engineEvents.find((e) => e.type === 'end');
    assert.ok(engEnd, f + ': the engine finds an end');
    if (sorEnd && !sorEnd.flags.includes('light-continues')) {
      assert.equal(t.endM, sorEnd.xM, f + ': endM is the OTDR end event');
      if (/fastreporter/.test(f)) {
        // re-saved file: the stored end marker sits 44 m past the reflection; the engine ends on the reflection
        assert.ok(near(t.sorEvents, engEnd!.xM, tol).length > 0 && engEnd!.xM < sorEnd.xM, f + ': engine end on the stored reflection before the marker');
      } else {
        assert.ok(Math.abs(engEnd!.xM - sorEnd.xM) <= tol, `${f}: engine end ${engEnd!.xM.toFixed(1)} vs OTDR end ${sorEnd.xM.toFixed(1)} (tol ${tol.toFixed(1)})`);
      }
    }
    const a = t.agreement!;
    conf += a.confirmed; comp += a.comparable;
    rows.push(`${f.padEnd(50)} ${t.meta.supplier.padEnd(16).slice(0, 16)} ${String(t.meta.wavelengthNm).padStart(4)} nm ${String(t.meta.pulseNs).padStart(5)} ns  OTDR events ${String(a.sorEvents).padStart(2)}  confirmed ${a.confirmed}/${a.comparable}  engine-only ${a.engineOnly}  end ${t.endM?.toFixed(1)} m  ${ms} ms`);
  }
  console.log('\n' + rows.join('\n') + `\noverall: ${conf}/${comp} OTDR events confirmed by the independent analysis (${(100 * conf / comp).toFixed(0)} %)\n`);
  assert.ok(conf / comp >= 0.9, 'at least 90 % of the OTDR events are confirmed');
  for (const f of files) assert.ok((analyzed(f).agreement!.rate ?? 1) >= 0.7, f + ': at least 70 % confirmed');
});

test('EXFO MFD-gainer pair: the gainer at 478 m is a negative-loss event at both wavelengths, confirmed by the engine', () => {
  for (const f of ['example4-exfo-ftb4ftbx730c-mfdgainer-1310nm.sor', 'example4-exfo-ftb4ftbx730c-mfdgainer-1550nm.sor']) {
    const t = analyzed(f);
    const g = near(t.events, 477.6, 5, (e) => e.source === 'sor')[0];
    assert.ok(g, f + ': OTDR event at 478 m');
    assert.equal(g.type, 'gain');
    assert.ok(g.lossDb! < -0.3, f + ': negative loss ' + g.lossDb);
    assert.ok(g.flags.includes('confirmed-by-engine'), f + ': the engine sees the gainer too');
    const e = near(t.engineEvents, 477.6, 5)[0];
    assert.ok(e && e.type === 'gain' && e.lossDb! < -0.25, f + ': engine gainer ' + e?.lossDb);
    assert.ok(t.launch.detected && t.launch.xM === 0 && /user offset/.test(t.launch.note), f + ': launch compensated by the user offset');
  }
});

test('EXFO MaxTester: double-bounce ghosts in the noise are flagged; the saturated end is the end', () => {
  const t = analyzed('example2-exfo-maxtester730c.sor');
  for (const x of [7327.5, 7501.8]) {
    const g = near(t.events, x, 5)[0];
    assert.ok(g && g.flags.includes('possible-ghost'), 'ghost at ' + x);
  }
  assert.ok(t.warnings.some((w) => /ghost/.test(w) && /2 x 3,739\.\d m - 150\.\d m/.test(w)));
  const end = t.events.find((e) => e.type === 'end')!;
  assert.ok(end.saturated && Math.abs(end.xM - 3739.2) < 1);
  assert.ok(t.launch.detected && Math.abs(t.launch.xM! - 150.3) < 1 && /Assumed/.test(t.launch.note), 'launch assumed at the 150 m connector');
  assert.equal(t.agreement!.engineOnly, 0, 'no engine-only events on this clean fiber');
});

test('Anritsu: reflectances corrected for the -60 dB backscatter coefficient setting', () => {
  const t = analyzed('example3-anritsu-accessmastermt9085.sor');
  const end = t.sorEvents.find((e) => e.type === 'end')!;
  assert.ok(Math.abs(end.reflDb! - (4.014 - 19.4)) < 0.05, 'end reflectance ' + end.reflDb);
  assert.ok(end.flags.includes('reflectance-corrected-for-bc'));
  const c = t.sorEvents.find((e) => Math.abs(e.xM - 1010.7) < 1)!;
  const ce = near(t.engineEvents, c.xM, 2 * W(t))[0];
  assert.ok(Math.abs(c.reflDb! - ce.reflDb!) < 1.5, `corrected ${c.reflDb} vs engine ${ce.reflDb}`);
  assert.ok(t.warnings.some((w) => /19\.4 dB high/.test(w)));
});

test('RTU / HRD trace: light continues past the OTDR end marker to the reflector at 537 m', () => {
  const t = analyzed('example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor');
  const m = t.sorEvents.find((e) => e.flags.includes('otdr-end-marker'))!;
  assert.ok(m && Math.abs(m.xM - 15.3) < 0.5 && m.flags.includes('light-continues'));
  assert.ok(m.lossDb! > 6 && m.lossDb! < 11, 'drop at the marker ' + m.lossDb);
  assert.ok(t.endM !== null && Math.abs(t.endM - 536.7) < 3, 'end at the HRD ' + t.endM);
  assert.ok(t.warnings.some((w) => /not the end of the fiber/.test(w)));
  const p = pickFaultEvent(t);
  assert.ok(Math.abs(p.event.xM - 536.7) < 3 && p.alternatives.some((a) => a.event === m));
});

test('FastReporter re-save is flagged; the instrument original reads consistently', () => {
  const fr = analyzed('example1-noyes-ofl280-fastreporter-save.sor');
  assert.ok(fr.warnings.some((w) => /re-saved by PC software/.test(w)));
  assert.ok(fr.warnings.some((w) => /falls before the OTDR's end marker/.test(w)));
  const o = analyzed('example1-noyes-ofl280.sor');
  assert.ok(!o.warnings.some((w) => /re-saved/.test(w)));
  assert.ok(o.launch.detected && o.launch.xM === 0);
});

test('a real end reflection whose tail the slope reading cannot read hides the trace to the first noise floor (review 7)', () => {
  // The NOYES end reflection stays over the end step for more than three pulse widths, so tailAfter gives no
  // reading; the receiver's slow tail then sits several dB over the noise for about 400 m. Without the
  // fallback that stretch would be ordinary noise and an expected end inside it would read as a break.
  const t = analyzed('example1-noyes-ofl280.sor');
  assert.ok(t.endTail, 'endTail');
  assert.ok(Math.abs(t.endTail!.reflectionM - t.endM!) < 2 * W(t), `the tail is read from the end reflection: ${t.endTail!.reflectionM} vs ${t.endM}`);
  assert.ok(t.endTail!.tailEndM - t.endTail!.reflectionM > 300, `hidden to the noise floor: ${t.endTail!.tailEndM}`);
  const inside = (t.endTail!.reflectionM + t.endTail!.tailEndM) / 2;
  assert.equal(continuityOf(t, inside), 'cannot_tell');
});

test('launch detection', () => {
  assert.ok(analyzed('M200_Sample_005_S13.sor').launch.detected);
  assert.equal(analyzed('M200_Sample_005_S13.sor').launch.xM, 0);
  assert.equal(analyzed('demo_ab.sor').launch.detected, false);
  const given = analyzeTrace(load('demo_ab.sor'), { launchM: 250 });
  assert.ok(given.launch.detected && given.launch.xM === 250);
  // a 2 km launch box (boundary of the typical range) on a simulated trace
  const link = { elements: [{ t: 'fiber', len: 2000.5 }, { t: 'connector', loss: 0.3, refl: -48 }, { t: 'fiber', len: 6000 }, { t: 'splice', loss: 0.2 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 }] };
  const res = BSEngine.simulate(link, { lambda: 1550, pulseNs: 100, rangeM: 20000, avgSec: 30, seed: 3 });
  const t = analyzeTrace(parseSor(traceToSor(res)));
  const disp = 2000.5 * BSEngine.atLambda(BSEngine.FIBER_TYPES.G652D.n, 1550) / res.settings.ior;
  assert.ok(t.launch.detected && Math.abs(t.launch.xM! - disp) < 2 * res.pulseWidthM, 'launch at ' + t.launch.xM);
});

test('pickFaultEvent on real fixtures: the end is the prime candidate on an outage, with alternatives', () => {
  for (const f of files) {
    const t = analyzed(f);
    const p = pickFaultEvent(t);
    assert.ok(p.event && typeof p.why === 'string' && p.why.length > 40, f);
    assert.ok(!p.event.flags.includes('possible-ghost'), f + ': never a ghost');
    if (t.endM !== null) assert.ok(Math.abs(p.event.xM - t.endM) <= Math.max(2 * W(t), 5), f + ': picks the end');
    assert.ok(p.why.indexOf('\u2014') < 0);
  }
  const t = analyzed('M200_Sample_005_S13.sor');
  const p = pickFaultEvent(t, { prefer: 'largest-loss' });
  assert.ok(Math.abs(p.event.xM - 91.4) < 1 && p.event.lossDb! > 0.75, 'largest loss is the 0.79 dB connector');
  const q = pickFaultEvent(t, { prefer: 400 });
  assert.ok(Math.abs(q.event.xM - 395.3) < 1, 'nearest event to 400 m');
  const r = pickFaultEvent(t, { expectedEndM: 3787 });
  assert.ok(Math.abs(r.event.xM - 91.4) < 1 && /reaches its expected end/.test(r.why), 'end reached: the out-of-spec connector');
  const s = pickFaultEvent(t, { expectedEndM: 6000 });
  assert.ok(s.event.type === 'end' && /short of where this fiber should end/.test(s.why));
});

// ───────────────────────── synthetic traces for the pick rules

function ev(id: string, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null = null, flags: string[] = [], source: 'sor' | 'engine' = 'sor'): TraceEvent {
  return { id, source, index: 1, xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: null, flags: ['confirmed-by-engine'].concat(flags) };
}
function trace(events: TraceEvent[], launchM: number | null, lambda = 1550): AnalyzedTrace {
  const end = events.find((e) => e.type === 'end');
  return {
    id: 'x', fileName: 'x.sor', sha256: '', warnings: [], sorEvents: events, engineEvents: [], events, endM: end ? end.xM : null, totalLossDb: null, noiseFloorDb: -60,
    launch: { detected: launchM !== null, xM: launchM, note: '' },
    meta: { wavelengthNm: lambda, pulseNs: 100, ior: 1.4682, bscDb: -81.7, rangeM: 20000, spacingM: 1, n: 20000, averages: 1, averagingTimeS: 30, dateIso: '', cableId: '', fiberId: '', locationA: '', locationB: '', operator: '', comment: '', supplier: '', mainframe: '', softwareRev: '' },
  };
}

test('pickFaultEvent rules: far-end plant, launch connector, spec limits, ghosts', () => {
  // a splitter step AT the expected far end is plant, not the fault; the dirty FDP at the launch end is
  const a = trace([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 1.32, -37), ev('s', 2500, 'nonreflective', 0.08), ev('p', 4080, 'splitter', 9.64), ev('e', 4400, 'end', null)], 1000);
  const pa = pickFaultEvent(a, { expectedEndM: 4080 });
  assert.equal(pa.event.id, 'l');
  assert.ok(pa.alternatives.some((x) => x.event.id === 'p' && /far-end termination/.test(x.why)));
  // a reflective connector fault before a far-end splitter
  const b = trace([ev('f', 0, 'front', null, -50), ev('l', 1000, 'launch', 0.25, -55), ev('c', 3944, 'reflective', 4.19, -22.6), ev('p', 12662, 'splitter', 9.74), ev('e', 13240, 'end', null)], 1000);
  assert.equal(pickFaultEvent(b, { expectedEndM: 12663 }).event.id, 'c');
  // end reached, a 0.40 dB bend is over the 0.3 dB splice limit (a 0.45 dB connector is not over 0.75)
  const c = trace([ev('f', 0, 'front', null, -50), ev('l', 500, 'launch', 0.45, -50), ev('b', 6931, 'nonreflective', 0.397), ev('e', 8335, 'end', null, -14)], 500);
  const pc = pickFaultEvent(c, { expectedEndM: 8335 });
  assert.equal(pc.event.id, 'b');
  assert.ok(/Over the 0.3 dB splice limit/.test(pc.why));
  // nothing over the limits: the largest relative to its limit, with a wavelength hint at 1310
  const d = trace([ev('f', 0, 'front', null, -50), ev('s', 3000, 'nonreflective', 0.2), ev('e', 8335, 'end', null, -14)], null, 1310);
  const pd = pickFaultEvent(d, { expectedEndM: 8335 });
  assert.equal(pd.event.id, 's');
  assert.ok(/1550/.test(pd.why));
  // ghosts are never picked, even when they look like the biggest event
  const g = trace([ev('f', 0, 'front', null, -50), ev('x', 1000, 'reflective', 2.5, -30, ['possible-ghost']), ev('e', 5000, 'end', null)], null);
  assert.equal(pickFaultEvent(g, { prefer: 'largest-loss' }).event.id, 'e');
  // an engine-only event that the second opinion did not reproduce is never picked
  const h = trace([ev('f', 0, 'front', null, -50), ev('y', 1000, 'nonreflective', 1.0, null, ['engine-only', 'not-reproduced'], 'engine'), ev('e', 5000, 'end', null)], null);
  assert.equal(pickFaultEvent(h, { expectedEndM: 5000 }).event.id, 'e');
  // explicit threshold overrides the spec limits
  assert.equal(pickFaultEvent(c, { expectedEndM: 8335, thresholdDb: 0.42 }).event.id, 'l');
});

// ───────────────────────── Backscatter simulations -> .sor -> analysis

function shoot(id: string, lambda: number, strand?: number) {
  const s = BS_SCENARIOS.find((x: any) => x.id === id);
  const st = strand ?? s.ideal.strand;
  const launchM = s.ideal.launch ? s.launchCableM : 0;
  const link = BSRoute.buildLink(s, st, { launchM });
  const settings = { lambda, pulseNs: s.ideal.pulseNs, rangeM: s.ideal.rangeM, avgSec: s.ideal.avgSec, seed: 11, ior: s.ideal.ior ?? BSRoute.groupIndex(s.cable.fiberType, lambda) };
  const res = BSEngine.simulate(link, settings);
  const bytes = traceToSor(res, undefined, { cableId: s.id, fiberId: String(st) });
  const t = analyzeTrace(parseSor(bytes), { fileName: `${s.id}-${st}-${lambda}.sor` });
  const f = BSRoute.faultTruth(s)[0];
  const truth = BSRoute.displayAt(s, f.fiberM, { lambda, launchM, ior: settings.ior, strand: st });
  const expEnd = BSRoute.displayAt(s, BSRoute.strandEnd(s, st), { lambda, launchM, ior: settings.ior, strand: st });
  return { s, res, bytes, t, f, truth, expEnd, W: res.pulseWidthM };
}

test('traceToSor: plowed-under strand 1 (ideal settings) re-parses and the pick lands on the break within 2W', () => {
  for (const lambda of [1310, 1550]) {
    const r = shoot('plowed-under', lambda, 1);
    const sor = parseSor(r.bytes);
    assert.equal(sor.checksum.ok, true);
    assert.equal(sor.supplier.name, 'Backscatter');
    assert.ok(sor.events.length >= 3 && sor.events[sor.events.length - 1].isEnd, 'OTDR-style event table with an end');
    const p = pickFaultEvent(r.t);
    assert.ok(Math.abs(p.event.xM - r.truth) <= 2 * r.W, `${lambda}: pick ${p.event.xM.toFixed(1)} vs truth ${r.truth.toFixed(1)} (2W ${(2 * r.W).toFixed(1)})`);
    assert.equal(p.event.type, 'end');
    assert.ok(p.event.reflDb === null || p.event.reflDb < -60, 'non-reflective break');
    const p2 = pickFaultEvent(r.t, { expectedEndM: r.expEnd });
    assert.ok(Math.abs(p2.event.xM - r.truth) <= 2 * r.W && /short of where this fiber should end/.test(p2.why));
    assert.ok(r.t.launch.detected && Math.abs(r.t.launch.xM! - 1000) < 2 * r.W, 'launch found at 1000 m');
  }
});

test('traceToSor: Backscatter scenario sweep (pick with the expected fiber end)', () => {
  const must: Record<string, number[]> = { 'plowed-under': [1310, 1550], 'squirrel-tax': [1310, 1550], 'first-light': [1310, 1550], glaze: [1550, 1625], 'ghost-of-moosehead': [1650, 1625], 'downeast-long-haul': [1550, 1310], 'opening-day': [1310, 1550] };
  const rows: string[] = [];
  for (const s of BS_SCENARIOS) {
    for (const lambda of s.ideal.lambdas) {
      const r = shoot(s.id, lambda);
      const p = pickFaultEvent(r.t, { expectedEndM: r.expEnd });
      // a multi-event fault is found anywhere inside its own run of events
      const at = (fiberM: number) => BSRoute.displayAt(s, fiberM, { lambda, launchM: s.ideal.launch ? s.launchCableM : 0, ior: s.ideal.ior ?? BSRoute.groupIndex(s.cable.fiberType, lambda), strand: s.ideal.strand });
      const perStrand = s.faults[0].perStrand?.[s.ideal.strand]?.events ?? [];
      const targets = [r.truth].concat((r.f.events ?? []).map((e: any) => at(e.fiberM)),
        perStrand.map((e: any) => at(r.f.fiberM + (e.dFt ?? 0) * 0.3048 * (1 + s.cable.efl))));
      const d = Math.min(...targets.map((x) => Math.abs(p.event.xM - x)));
      const hit = d <= Math.max(2 * r.W, 5);
      rows.push(`${s.id.padEnd(20)} ${lambda} ${r.f.type.padEnd(9)} truth ${r.truth.toFixed(1).padStart(8)}  pick ${p.event.xM.toFixed(1).padStart(8)} ${p.event.type.padEnd(13)} ${hit ? 'HIT' : 'miss'}  agree ${r.t.agreement!.confirmed}/${r.t.agreement!.comparable}`);
      if (must[s.id]?.includes(lambda)) assert.ok(hit, `${s.id} ${lambda}: pick ${p.event.xM.toFixed(1)} vs ${targets.map((x) => x.toFixed(1)).join('/')}`);
      assert.ok((r.t.agreement!.rate ?? 1) >= 0.8, `${s.id} ${lambda}: re-analysis agrees with the engine's own table`);
    }
  }
  console.log('\n' + rows.join('\n') + '\n(glaze 1310: the bend does not show at 1310 by design; gainer needs a bidirectional average)\n');
});

/** pyotdr, an independent reader of .sor files, is not on every machine: the tests that need it show as skipped, with this reason. */
function noPyotdr(): string | false {
  try { execFileSync('python3', ['-c', 'import pyotdr'], { stdio: 'ignore', timeout: 20000 }); return false; } catch { return 'python3 with pyotdr not available'; }
}

test('traceToSor with explicit events and general info', async (t) => {
  const link = { elements: [{ t: 'fiber', len: 3000 }, { t: 'splice', loss: 0.25 }, { t: 'fiber', len: 2000 }, { t: 'end', refl: null }] };
  const res = BSEngine.simulate(link, { lambda: 1310, pulseNs: 100, rangeM: 10000, avgSec: 30, seed: 5 });
  res.timestamp = 1700000000;
  const events: TraceEvent[] = [ev('a', 0, 'front', null, -50), ev('b', 3000, 'nonreflective', 0.25), ev('c', 5000, 'end', null)];
  const bytes = traceToSor(res, events, { cableId: 'C1', fiberId: '7', locationA: 'Hut', locationB: 'Cab' });
  const again = traceToSor(res, events, { cableId: 'C1', fiberId: '7', locationA: 'Hut', locationB: 'Cab' });
  assert.deepEqual(bytes, again, 'deterministic with a timestamp');
  const sor = parseSor(bytes);
  assert.equal(sor.general.cableId, 'C1');
  assert.equal(sor.general.locationB, 'Cab');
  assert.equal(sor.fixed.timestamp, 1700000000);
  assert.equal(sor.events.length, 3);
  assert.ok(Math.abs(sor.events[1].distanceM - 3000) < 0.05 && Math.abs(sor.events[1].spliceLossDb! - 0.25) < 0.001);
  assert.ok(sor.events[2].isEnd);
  for (let i = 0; i < res.n; i += 97) assert.ok(Math.abs(sor.data.samplesDb[i] - res.trace[i]) < 0.0011, 'sample ' + i);
  await t.test('pyotdr reads it', { skip: noPyotdr() }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'tts-'));
    writeFileSync(join(dir, 'sim.sor'), bytes);
    const out = execFileSync('python3', ['-c', 'import logging,sys,json\nlogging.disable(logging.CRITICAL)\nfrom pyotdr import sorparse\nst,r,td=sorparse(sys.argv[1])\nprint(json.dumps([st,r["Cksum"]["match"],r["KeyEvents"]["num events"],r["SupParams"]["supplier"]]))', join(dir, 'sim.sor')], { encoding: 'utf8', timeout: 60000 });
    assert.deepEqual(JSON.parse(out), ['ok', true, 3, 'Backscatter']);
  });
});

test('analyzeTrace never throws on anything parseSor accepts (fuzzed real files)', () => {
  let a = 99;
  const r = () => { a = (a * 1103515245 + 12345) >>> 0; return a / 4294967296; };
  let ran = 0;
  for (const f of files) {
    const b = new Uint8Array(readFileSync(join(FIX, f)));
    for (let i = 0; i < 12; i++) {
      const m = b.slice();
      for (let k = 0; k < 6; k++) { const at = Math.floor(r() * m.length); m[at] = Math.floor(r() * 256); }
      let sor;
      try { sor = parseSor(m); } catch (e) { assert.ok(e instanceof SorParseError); continue; }
      const t = analyzeTrace(sor);
      assert.ok(Array.isArray(t.events));
      try { pickFaultEvent(t); } catch (e) { assert.match(String((e as Error).message), /no events/); }
      ran++;
    }
  }
  assert.ok(ran > 50, 'fuzzed files analyzed: ' + ran);
});
