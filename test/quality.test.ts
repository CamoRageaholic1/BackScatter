/**
 * Shot-quality findings: each one triggered and not triggered, on simulated single-mode traces
 * (BSEngine.simulate -> traceToSor -> parseSor -> analyzeTrace) where the engine can make the case,
 * and on synthetic AnalyzedTrace objects where it cannot (events closer than the pulse can separate
 * never reach the event table; the engine has no 850 / 1300 nm model).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BSEngine } from '../src/engine.js';
import { analyzeTrace, traceToSor } from '../src/trace/analyze.js';
import { applyLabels } from '../src/trace/labels.js';
import { parseSor } from '../src/sor/parse.js';
import type { AnalyzedTrace, PlantRoute, SorFile, TraceEvent } from '../src/contract.js';
import { defineSpan } from '../src/span/span.js';
import { endSnr, launchBandMinM, modeOfFiberType, modeOfSorFiberType, pulseToSeparate, recommendedLaunchM, shotQuality, worstSeverity, type Finding } from '../src/quality/quality.js';

const EM = String.fromCharCode(0x2014); // the em dash, never written literally
type Link = { elements: Array<Record<string, unknown>> };
interface Shot { res: any; sor: SorFile; t: AnalyzedTrace }
const cache = new Map<string, Shot>();
function shoot(link: Link, settings: Record<string, unknown>, general?: Record<string, unknown>, launchM?: number): Shot {
  const key = JSON.stringify([link, settings, general, launchM]);
  if (!cache.has(key)) {
    const res = BSEngine.simulate(link, { avgSec: 30, seed: 3, ...settings });
    const sor = parseSor(traceToSor(res, undefined, general));
    cache.set(key, { res, sor, t: analyzeTrace(sor, launchM !== undefined ? { launchM } : {}) });
  }
  return cache.get(key)!;
}
const codes = (fs: Finding[]) => fs.map((f) => f.code);
const find = (fs: Finding[], code: string) => fs.find((f) => f.code === code);
const has = (fs: Finding[], code: string, sev?: Finding['severity']) => fs.some((f) => f.code === code && (!sev || f.severity === sev));

const FULL: Link = { elements: [
  { t: 'fiber', len: 300 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 4000 }, { t: 'splice', loss: 0.1 },
  { t: 'fiber', len: 3000 }, { t: 'connector', loss: 0.9, refl: -45 }, { t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.4, refl: -48 },
  { t: 'fiber', len: 300 }, { t: 'end', refl: -14.7 },
] };
const full = (lambda: number) => shoot(FULL, { lambda, pulseNs: 30, rangeM: 20000, seed: 7 });
const longLink = (len: number): Link => ({ elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len }, { t: 'end', refl: -14.7 }] });
const launchLink = (launch: number): Link => ({ elements: [{ t: 'fiber', len: launch }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 6000 }, { t: 'end', refl: -14.7 }] });
const NOLAUNCH: Link = { elements: [{ t: 'fiber', len: 4000 }, { t: 'splice', loss: 0.2 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -40 }] };

function route(fiberType: string, gi?: Record<number, number>): PlantRoute {
  return {
    id: 'test-route', name: 'Test route (fictional)', provider: 'file',
    cable: { name: 'F1 test cable', fiberType, helixFactorPct: 1.5, ...(gi ? { groupIndex: gi } : {}) },
    insidePlant: { ifcFt: 0 }, structures: [], aEnd: { id: 'a', name: 'A hut' }, bEnd: { id: 'b', name: 'B cabinet' },
  };
}
function ev(id: string, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null, extra: Partial<TraceEvent> = {}): TraceEvent {
  return { id, source: 'sor', index: Number(id.split('-')[1]), xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: 0.2, flags: ['confirmed-by-engine'], ...extra };
}
function synth(events: TraceEvent[], meta: Partial<AnalyzedTrace['meta']> = {}, endM: number | null = events.find((e) => e.type === 'end')?.xM ?? null): AnalyzedTrace {
  const launch = events.find((e) => e.type === 'launch');
  return {
    id: 's', fileName: 's.sor', sha256: '', warnings: [], sorEvents: events, engineEvents: [], events, endM, totalLossDb: null, noiseFloorDb: -50,
    launch: { detected: !!launch, xM: launch ? launch.xM : null, note: '' },
    meta: { wavelengthNm: 1550, pulseNs: 100, ior: 1.4682, bscDb: -81.7, rangeM: 20000, spacingM: 0.5, n: 40000, averages: 1, averagingTimeS: 30, dateIso: '', cableId: '', fiberId: '', locationA: '', locationB: '', operator: '', comment: '', supplier: '', mainframe: '', softwareRev: '', ...meta },
  };
}

test('a clean shot with launch and receive cables and both wavelengths has nothing to report', () => {
  const s = full(1550);
  const span = defineSpan(s.t, { sor: s.sor, receiveStart: 'sor-5' });
  const q = shotQuality(s.t, s.sor, { span, otherWavelengthsNm: [1310], route: route('G652D', { 1550: 1.4682 }), expectedLengthM: 9600 });
  assert.deepEqual(codes(q), [], q.map((f) => f.message).join(' | '));
  assert.equal(worstSeverity(q), 'ok');
  const snr = endSnr(s.t, s.sor);
  assert.ok(snr && snr.snrDb > 8, 'plenty of signal at the end: ' + snr?.snrDb);
});

test('pulse-too-wide and event-in-dead-zone: events closer than the dead zones of the pulse', () => {
  const evs = [ev('sor-1', 0, 'front', null, -50), ev('sor-2', 300, 'launch', 0.3, -50), ev('sor-3', 1000, 'reflective', 0.3, -45), ev('sor-4', 1008, 'reflective', 0.3, -45), ev('sor-5', 5000, 'end', null, -14)];
  const wide = shotQuality(synth(evs, { pulseNs: 100 }), null);
  const f = find(wide, 'pulse-too-wide')!;
  assert.ok(f && f.severity === 'warn' && Math.abs(f.value! - 8) < 1e-9, 'triggered at 100 ns (event dead zone about 10 m)');
  assert.deepEqual(f.eventIds, ['sor-3', 'sor-4']);
  assert.equal(pulseToSeparate(8, 1550, 'edz'), 50);
  assert.match(f.suggestion, /50 ns pulse or shorter/);
  assert.ok(!has(shotQuality(synth(evs, { pulseNs: 30 }), null), 'pulse-too-wide'), 'not at 30 ns (about 3 m)');

  const evs2 = [ev('sor-1', 0, 'front', null, -50), ev('sor-2', 300, 'launch', 0.3, -50), ev('sor-3', 1000, 'reflective', 0.3, -40), ev('sor-4', 1015, 'nonreflective', 0.2, null), ev('sor-5', 5000, 'end', null, -14)];
  const dzq = shotQuality(synth(evs2, { pulseNs: 100 }), null);
  const d = find(dzq, 'event-in-dead-zone')!;
  assert.ok(d && d.severity === 'warn' && d.eventIds![0] === 'sor-4' && /attenuation dead zone/.test(d.message), 'inside the 22 m attenuation dead zone at 100 ns');
  assert.ok(!has(dzq, 'pulse-too-wide'));
  assert.ok(!has(shotQuality(synth(evs2, { pulseNs: 30 }), null), 'event-in-dead-zone'), 'clear at 30 ns (about 7 m)');
});

test('merged-events: the OTDR marked an event as several merged ones', () => {
  const s = full(1310);
  assert.ok(!has(shotQuality(s.t, s.sor), 'merged-events'));
  const sor = { ...s.sor, events: s.sor.events.map((e, i) => (i === 2 ? { ...e, kind: 'multiple' as const } : e)) };
  const m = find(shotQuality(s.t, sor), 'merged-events')!;
  assert.ok(m && m.severity === 'info' && /4,300 m/.test(m.message));
});

test('launch cable length vs pulse (VIAVI sizes), no launch cable, receive cable length', () => {
  assert.equal(launchBandMinM(30), 10);
  assert.equal(launchBandMinM(275), 100);
  assert.equal(launchBandMinM(3000), 1000);
  assert.ok(Math.abs(recommendedLaunchM(1000, 1550, false).minM - (BSEngine.deadZones(1000, 1550).adz + 2 * BSEngine.pulseWidthM(1000, 1.468))) < 1e-9);
  // 150 m at 500 ns: past the front dead zone (about 104 m) but short of the recommended 206 m
  const w = shoot(launchLink(150), { lambda: 1550, pulseNs: 500, rangeM: 20000 });
  assert.ok(w.t.launch.detected);
  const fw = find(shotQuality(w.t, w.sor), 'launch-too-short')!;
  assert.ok(fw && fw.severity === 'warn' && Math.abs(fw.value! - 150) < 5, fw?.message);
  // 150 m at 1 us, given by the tech: inside the 202 m dead zone
  const f = shoot(launchLink(150), { lambda: 1550, pulseNs: 1000, rangeM: 20000 }, undefined, 150);
  const ff = find(shotQuality(f.t, f.sor), 'launch-too-short')!;
  assert.ok(ff && ff.severity === 'fail' && /cannot be measured at all/.test(ff.message));
  // 150 m at 275 ns is enough; 300 m at 30 ns is enough
  assert.ok(!has(shotQuality(shoot(launchLink(150), { lambda: 1550, pulseNs: 275, rangeM: 20000 }).t, null), 'launch-too-short'));
  const ok = full(1550);
  assert.ok(!has(shotQuality(ok.t, ok.sor), 'launch-too-short') && !has(shotQuality(ok.t, ok.sor), 'no-launch-cable'));
  // no launch cable at all
  const n = shoot(NOLAUNCH, { lambda: 1310, pulseNs: 30, rangeM: 20000 });
  const nl = find(shotQuality(n.t, n.sor), 'no-launch-cable')!;
  assert.ok(nl && nl.severity === 'info' && /launch cable of at least/.test(nl.suggestion));
  // receive cable: 300 m is fine at 30 ns; 8 m is short (recommended about 13 m)
  const good = defineSpan(ok.t, { sor: ok.sor, receiveCableM: 300 });
  assert.ok(!has(shotQuality(ok.t, ok.sor, { span: good }), 'receive-too-short'));
  const short = defineSpan(ok.t, { sor: ok.sor, receiveCableM: 8 });
  assert.ok(short.end.cable);
  const rs = find(shotQuality(ok.t, ok.sor, { span: short }), 'receive-too-short')!;
  assert.ok(rs && rs.severity === 'warn' && Math.abs(rs.value! - 8) < 0.5, rs?.message);
});

test('far end: in the noise, little dynamic range left, not found', () => {
  // 60 km at 30 ns and 5 s: the trace fades out about 8 km short of the far end
  const noisy = shoot(longLink(60000), { lambda: 1550, pulseNs: 30, rangeM: 160000, avgSec: 5 });
  const q = shotQuality(noisy.t, noisy.sor, { expectedLengthM: 61000 });
  const f = find(q, 'end-in-noise')!;
  assert.ok(f && f.severity === 'fail' && f.value! < 5 && /ran out, not a break/.test(f.message), f?.message);
  assert.equal(worstSeverity(q), 'fail');
  // 55 km at 30 ns and 30 s: the end is found, but only about 4 dB above the noise
  const low = shoot(longLink(55000), { lambda: 1550, pulseNs: 30, rangeM: 160000 });
  const l = find(shotQuality(low.t, low.sor, { expectedLengthM: 56000 }), 'low-snr-at-end')!;
  assert.ok(l && l.severity === 'warn' && l.value! >= 2 && l.value! < 5, l?.message);
  // 45 km: clear
  const clear = shoot(longLink(45000), { lambda: 1550, pulseNs: 30, rangeM: 160000 });
  const cq = shotQuality(clear.t, clear.sor, { expectedLengthM: 46000 });
  assert.ok(!has(cq, 'end-in-noise') && !has(cq, 'low-snr-at-end'));
  // no end at all
  const ne = synth([ev('sor-1', 0, 'front', null, -50), ev('sor-2', 300, 'launch', 0.3, -50)], {}, null);
  assert.ok(has(shotQuality(ne, null), 'end-not-found', 'fail'));
  assert.ok(!has(cq, 'end-not-found'));
});

test('short-averaging: warn when the end is noisy, info when it is still clear, nothing at 30 s', () => {
  const noisy = shoot(longLink(60000), { lambda: 1550, pulseNs: 30, rangeM: 160000, avgSec: 5 });
  const w = find(shotQuality(noisy.t, noisy.sor, { expectedLengthM: 61000 }), 'short-averaging')!;
  assert.ok(w && w.severity === 'warn' && w.value === 5 && /at least 30 s/.test(w.message) && /0.75 dB/.test(w.suggestion));
  const quick = shoot(launchLink(300), { lambda: 1550, pulseNs: 100, rangeM: 20000, avgSec: 5 });
  const i = find(shotQuality(quick.t, quick.sor), 'short-averaging')!;
  assert.ok(i && i.severity === 'info' && /at least 20 s/.test(i.message));
  const ok = full(1550);
  assert.ok(!has(shotQuality(ok.t, ok.sor), 'short-averaging'));
});

test('range-too-short: under 1.5 times the fiber (warn), shorter than the fiber (fail)', () => {
  const n = shoot(NOLAUNCH, { lambda: 1310, pulseNs: 30, rangeM: 10000 });
  const w = find(shotQuality(n.t, n.sor), 'range-too-short')!;
  assert.ok(w && w.severity === 'warn' && w.value! > 1 && w.value! < 1.5, w?.message);
  const f = find(shotQuality(n.t, n.sor, { expectedLengthM: 12000 }), 'range-too-short')!;
  assert.ok(f && f.severity === 'fail' && /from the as-built/.test(f.message));
  const ok = shoot(NOLAUNCH, { lambda: 1310, pulseNs: 30, rangeM: 20000 });
  assert.ok(!has(shotQuality(ok.t, ok.sor), 'range-too-short'));
});

test('ior-mismatch: the IOR on the unit vs the cable group index at that wavelength', () => {
  const s = shoot(launchLink(1000), { lambda: 1550, pulseNs: 100, rangeM: 20000, ior: 1.46 });
  const q = shotQuality(s.t, s.sor, { route: route('G652D', { 1550: 1.4682 }) });
  const f = find(q, 'ior-mismatch')!;
  const perKm = 1000 * (1 - 1.46 / 1.4682);
  assert.ok(f && f.severity === 'warn' && Math.abs(f.value! - (1.46 - 1.4682)) < 1e-9, f?.message);
  assert.ok(f.message.includes(`${(Math.round(perKm * 10) / 10).toFixed(1)} m per km long`) && /1\.4682/.test(f.suggestion));
  const ok = full(1550);
  assert.ok(!has(shotQuality(ok.t, ok.sor, { cableGroupIndex: 1.4682 }), 'ior-mismatch'));
  assert.ok(!has(shotQuality(ok.t, ok.sor, { route: route('G652D') }), 'ior-mismatch'), 'no group index in the route: nothing to compare');
  assert.ok(has(shotQuality(ok.t, ok.sor, { cableGroupIndex: 1.4686 }), 'ior-mismatch', 'info'), '0.0004 off: info');
});

test('wavelength vs fiber type (route and file), and a route / file conflict', () => {
  assert.equal(modeOfFiberType('OM3'), 'multimode');
  assert.equal(modeOfFiberType('50/125 OM4 riser'), 'multimode');
  assert.equal(modeOfFiberType('G652D'), 'singlemode');
  assert.equal(modeOfFiberType('LEGACY'), 'singlemode');
  assert.equal(modeOfFiberType('vendor text'), null);
  assert.equal(modeOfSorFiberType(651), 'multimode');
  assert.equal(modeOfSorFiberType(652), 'singlemode');
  const s = full(1310);
  const mm = find(shotQuality(s.t, s.sor, { route: route('OM3') }), 'wavelength-fiber-mismatch')!;
  assert.ok(mm && mm.severity === 'fail' && /multimode OTDR module/.test(mm.suggestion));
  assert.ok(!has(shotQuality(s.t, s.sor, { route: route('G652D') }), 'wavelength-fiber-mismatch'));
  const file651 = shoot(FULL, { lambda: 1550, pulseNs: 30, rangeM: 20000, seed: 7 }, { fiberType: 651 });
  assert.equal(file651.sor.general.fiberType, 651);
  assert.ok(has(shotQuality(file651.t, file651.sor), 'wavelength-fiber-mismatch', 'fail'), 'the file says multimode, shot at 1550 nm');
  const conflict = shotQuality(s.t, s.sor, { route: route('OM4') });
  assert.ok(has(conflict, 'fiber-type-conflict', 'warn'), 'route OM4, file G.652');
  // a multimode wavelength on a single-mode route (synthetic 850 nm trace)
  const t850 = synth([ev('sor-1', 0, 'front', null, -40), ev('sor-2', 100, 'launch', 0.3, -40), ev('sor-3', 1500, 'end', null, -14)], { wavelengthNm: 850, pulseNs: 10 });
  assert.ok(has(shotQuality(t850, null, { route: route('G652D') }), 'wavelength-fiber-mismatch', 'fail'));
  assert.ok(!has(shotQuality(t850, null, { route: route('OM4') }), 'wavelength-fiber-mismatch'));
});

test('saturated front, saturated events and ghosts', () => {
  const sat = shoot({ elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.5, refl: -20 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, frontRefl: -14 });
  const q = shotQuality(sat.t, sat.sor);
  assert.ok(has(q, 'saturated-front', 'warn'));
  const se = find(q, 'saturated-events')!;
  assert.ok(se && se.severity === 'warn' && se.eventIds!.length === 1 && /(999\.9|1,000) m/.test(se.message), se?.message);
  const g = find(q, 'ghosts')!;
  assert.ok(g && g.severity === 'warn' && /2,000 m/.test(g.message), 'the double bounce of the 1 km connector');
  // labeled by hand as a ghost: still reported, as info
  const gid = sat.t.events.find((e) => e.flags.includes('possible-ghost'))!.id;
  assert.equal(find(shotQuality(applyLabels(sat.t, { [gid]: 'ghost' }), sat.sor), 'ghosts')!.severity, 'info');
  const ok = full(1550);
  const qo = shotQuality(ok.t, ok.sor);
  assert.ok(!has(qo, 'saturated-front') && !has(qo, 'saturated-events') && !has(qo, 'ghosts'), 'a saturated open far end is normal');
});

test('single-wavelength: suggest the other wavelength for bends', () => {
  const a = full(1310);
  const f = find(shotQuality(a.t, a.sor), 'single-wavelength')!;
  assert.ok(f && f.severity === 'info' && /1550/.test(f.suggestion));
  assert.ok(!has(shotQuality(a.t, a.sor, { otherWavelengthsNm: [1550] }), 'single-wavelength'));
  const b = full(1550);
  assert.match(find(shotQuality(b.t, b.sor), 'single-wavelength')!.suggestion, /1310/);
  assert.ok(!has(shotQuality(b.t, b.sor, { otherWavelengthsNm: [1310, 1625] }), 'single-wavelength'));
  const t850 = synth([ev('sor-1', 0, 'front', null, -40), ev('sor-2', 100, 'launch', 0.3, -40), ev('sor-3', 1500, 'end', null, -14)], { wavelengthNm: 850, pulseNs: 10 });
  assert.match(find(shotQuality(t850, null), 'single-wavelength')!.suggestion, /1300 nm/);
  assert.ok(!has(shotQuality(t850, null, { otherWavelengthsNm: [1300] }), 'single-wavelength'));
});

test('every finding is plain, has a fix, and the list is ordered worst first', () => {
  const all: Finding[] = [];
  const sat = shoot({ elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.5, refl: -20 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, frontRefl: -14 });
  const noisy = shoot(longLink(60000), { lambda: 1550, pulseNs: 30, rangeM: 160000, avgSec: 5 });
  for (const q of [shotQuality(sat.t, sat.sor, { route: route('OM3', { 1550: 1.47 }) }), shotQuality(noisy.t, noisy.sor, { expectedLengthM: 61000 })]) {
    for (let i = 1; i < q.length; i++) assert.ok(['fail', 'warn', 'info'].indexOf(q[i - 1].severity) <= ['fail', 'warn', 'info'].indexOf(q[i].severity), 'ordered');
    all.push(...q);
  }
  assert.ok(all.length >= 8);
  for (const f of all) {
    assert.ok(f.message.length > 30 && f.suggestion.length > 20, f.code);
    assert.ok(!f.message.includes(EM) && !f.suggestion.includes(EM), f.code);
    assert.ok(['info', 'warn', 'fail'].includes(f.severity));
  }
});
