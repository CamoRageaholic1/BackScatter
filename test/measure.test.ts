/**
 * Manual measurement tools (src/measure): simulated traces with known truth (Backscatter engine ->
 * traceToSor -> parseSor), so every tolerance below is argued from the noise the tool itself reports
 * (its standard errors, checked against the scatter over seeds) and from systematic effects measured on
 * the simulator. The public sample files in test/fixtures/sor (pyOTDR / otdrs, see its README) are
 * used only for a robustness pass and a loose agreement check with the OTDRs' own tables.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BSEngine } from '../src/engine.js';
import { parseSor } from '../src/sor/parse.js';
import { traceToSor } from '../src/trace/analyze.js';
import type { SorFile, TraceEvent } from '../src/contract.js';
import {
  MEASURE_DEFAULTS, eventsAround, levelAt, measureEventAt, nearestEvent, orl, reflectance, resolutionM, sectionAttenuation, spliceLoss, twoPointLoss,
  type Measured,
} from '../src/measure/measure.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const here = dirname(fileURLToPath(import.meta.url));
const EM_DASH = String.fromCharCode(0x2014);

interface Shot { sor: SorFile; res: any; truth: any[]; W: number; dx: number; pf: number }
/**
 * Simulate a link and write it as .sor. The file's event table is the simulation's truth (as an OTDR
 * table would list them) unless `table: 'none'`. Seeded: the same arguments give the same bytes.
 */
function shoot(link: any, st: any, opts: { table?: 'truth' | 'none' } = {}): Shot {
  const res = BSEngine.simulate(link, { seed: 7, ...st });
  res.timestamp = 1700000000;
  const events: TraceEvent[] = [];
  if (opts.table !== 'none') {
    events.push({ id: 'f', source: 'sor', index: 1, xM: 0, type: 'front', lossDb: null, reflDb: -50, saturated: false, attBeforeDbPerKm: null, flags: [] });
    for (const e of res.truth.events) {
      events.push({ id: 'e' + events.length, source: 'sor', index: events.length + 1, xM: e.x, type: e.kind === 'end' || e.kind === 'break' ? 'end' : e.refl !== null ? 'reflective' : 'nonreflective', lossDb: e.loss, reflDb: e.refl, saturated: false, attBeforeDbPerKm: null, flags: [] });
    }
  }
  const sor = parseSor(traceToSor(res, events));
  return { sor, res, truth: res.truth.events, W: res.pulseWidthM, dx: sor.data.spacingM, pf: BSEngine.rxModel(res.settings.pulseNs, res.settings.ior).peakFactor };
}
const fiber = (len: number, extra: any = {}) => ({ t: 'fiber', len, ...extra });
const G652_ATT: Record<number, number> = { 1310: 0.33, 1550: 0.19 };

/** every string a result carries: no em dash, and the steps are well formed */
function checkText(r: Measured, label: string): void {
  for (const w of r.warnings) assert.ok(!w.includes(EM_DASH), `${label}: em dash in a warning`);
  for (const s of r.steps) {
    assert.ok(typeof s.step === 'string' && s.step.length > 0 && typeof s.unit === 'string' && typeof s.note === 'string', `${label}: step shape`);
    assert.ok(typeof s.value === 'number', `${label}: step value is a number`);
    assert.ok(!(s.step + s.note + s.unit).includes(EM_DASH), `${label}: em dash in a step`);
  }
}
const step = (r: Measured, name: RegExp) => r.steps.find((s) => name.test(s.step));

// ───────────────────────── splice loss

test('splice loss: a 0.30 dB fusion splice at 1310 and 1550 nm (5-point, 4-point and 2-point)', () => {
  for (const lambda of [1310, 1550]) {
    const s = shoot({ elements: [fiber(2000), { t: 'splice', loss: 0.3 }, fiber(3000), { t: 'end', refl: null }] }, { lambda, pulseNs: 100, rangeM: 10000, avgSec: 30 });
    const x = s.truth[0].x;
    const r = spliceLoss(s.sor, x);
    checkText(r, 'splice');
    assert.equal(r.reason, null);
    // tolerance: 4 reported standard errors (noise; see the seed test) + 0.01 dB for what noise does
    // not cover (the dB average of noisy samples, receiver residue); noiseless shots give < 0.001 dB
    assert.ok(Math.abs(r.lossDb! - 0.3) <= 4 * r.lossSeDb! + 0.01, `${lambda}: loss ${r.lossDb} +/- ${r.lossSeDb}`);
    assert.ok(r.lossSeDb! < 0.005, 'clean 30 s shot: sub-0.005 dB standard error');
    // the cursor is at the true start, so the Yokogawa 4-point (left line up to E) agrees
    assert.ok(Math.abs(r.fourPointLossDb! - 0.3) <= 0.02, `${lambda}: 4-point ${r.fourPointLossDb}`);
    // 2-point = loss + fiber between N and F
    const gap = r.right!.fromM - r.left!.toM;
    assert.ok(Math.abs(r.twoPointLossDb! - (0.3 + (G652_ATT[lambda] * gap) / 1000)) <= 0.02, `${lambda}: 2-point ${r.twoPointLossDb}`);
    // windows from the pulse width: left ends W + 2 samples before E, right starts at least W + 1.5 W + 2 samples after it
    assert.ok(x - r.left!.toM >= s.W && r.right!.fromM - x >= 2.5 * s.W, 'windows clear of the dead zone');
    assert.equal(step(r, /^loss \(5-point\)/)!.value, r.lossDb);
    const rf = reflectance(s.sor, x);
    assert.equal(rf.reflDb, null, 'a fusion splice has no reflection');
    assert.match(rf.reason!, /No reflective peak/);
    const e = measureEventAt(s.sor, x);
    assert.equal(e.type, 'nonreflective');
    assert.equal(e.lossDb, r.lossDb);
    assert.ok(Math.abs(e.attBeforeDbPerKm! - G652_ATT[lambda]) <= 0.005, `${lambda}: attenuation before ${e.attBeforeDbPerKm}`);
    assert.ok(e.flags.includes('user-marked'));
  }
});

test('standard errors match the scatter over 16 seeds (splice loss and section attenuation)', () => {
  // noisier than the other tests (3 s, 30 ns, 20 km) so the noise dominates everything systematic
  const link = { elements: [fiber(20000), { t: 'splice', loss: 0.3 }, fiber(10000), { t: 'end', refl: null }] };
  const zl: number[] = [], za: number[] = [];
  for (let seed = 1; seed <= 16; seed++) {
    const s = shoot(link, { lambda: 1550, pulseNs: 30, rangeM: 40000, avgSec: 3, seed });
    const r = spliceLoss(s.sor, s.truth[0].x);
    zl.push((r.lossDb! - 0.3) / r.lossSeDb!);
    const a = sectionAttenuation(s.sor, 12000, 19500);
    za.push((a.attenuationDbPerKm! - 0.19) / a.seDbPerKm!);
  }
  for (const [name, z] of [['splice', zl], ['attenuation', za]] as const) {
    const mean = z.reduce((p, q) => p + q, 0) / z.length;
    const rms = Math.sqrt(z.reduce((p, q) => p + q * q, 0) / z.length);
    // rms of 16 unit normals: 1 +/- 0.18; mean: 0 +/- 0.25 (3 sigma bounds below)
    assert.ok(rms > 0.5 && rms < 1.6, `${name}: rms z ${rms.toFixed(2)}`);
    assert.ok(Math.abs(mean) < 0.8, `${name}: mean z ${mean.toFixed(2)}`);
    assert.ok(Math.max(...z.map(Math.abs)) < 4, `${name}: max |z|`);
  }
});

// ───────────────────────── section attenuation

test('section attenuation: fiber of known dB/km at 1310 and 1550 nm', () => {
  const cases = [
    { lambda: 1310, el: fiber(6000), att: 0.33 },
    { lambda: 1550, el: fiber(6000), att: 0.19 },
    { lambda: 1310, el: fiber(6000, { att: 0.4 }), att: 0.4 },
    { lambda: 1550, el: fiber(6000, { att: 0.25 }), att: 0.25 },
  ];
  for (const k of cases) {
    const s = shoot({ elements: [k.el, { t: 'end', refl: null }] }, { lambda: k.lambda, pulseNs: 100, rangeM: 10000, avgSec: 30 });
    const r = sectionAttenuation(s.sor, 500, 5500);
    checkText(r, 'section');
    assert.equal(r.refused, null);
    // tolerance: 4 standard errors + 0.002 dB/km (the dB-average bias changes slightly along the fiber)
    assert.ok(Math.abs(r.attenuationDbPerKm! - k.att) <= 4 * r.seDbPerKm! + 0.002, `${k.lambda} ${k.att}: ${r.attenuationDbPerKm} +/- ${r.seDbPerKm}`);
    assert.ok(Math.abs(r.lossDb! - (r.attenuationDbPerKm! * 5)) < 1e-3, 'LSA loss = attenuation x length');
    assert.ok(r.n > 3000 && r.rmsDb! < 0.01);
    assert.ok(step(r, /attenuation$/) && step(r, /standard error of the attenuation/));
    // 2-point on the same fiber: level difference over the distance
    const t = twoPointLoss(s.sor, 1000, 5000);
    assert.ok(Math.abs(t.dbPerKm! - k.att) <= 0.01 && t.eventsBetween === 0, `2-point dB/km ${t.dbPerKm}`);
    assert.ok(Math.abs(t.lossLsaDb! - k.att * 4) <= 4 * t.lossSeDb! + 0.005);
  }
});

test('section attenuation refuses a window holding a reflection, too short, or in the noise; warns on a step', () => {
  const s = shoot({ elements: [fiber(2000), { t: 'splice', loss: 0.3 }, fiber(1000), { t: 'connector', loss: 0.5, refl: -45 }, fiber(2000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30 });
  const spike = sectionAttenuation(s.sor, 2100, 3900);
  assert.equal(spike.attenuationDbPerKm, null);
  assert.match(spike.refused!, /reflective spike/);
  assert.ok(Math.abs(spike.spike!.xM - 3000) < 2 * s.W, 'the spike is at the connector');
  const forced = sectionAttenuation(s.sor, 2100, 3900, { allowEvents: true });
  assert.ok(forced.attenuationDbPerKm !== null && forced.warnings.some((w) => /allowEvents/.test(w)));
  const short = sectionAttenuation(s.sor, 1000, 1000 + 5 * s.dx);
  assert.match(short.refused!, /Too short/);
  const noise = sectionAttenuation(s.sor, 6500, 9000);
  assert.match(noise.refused!, /noise/);
  const stepped = sectionAttenuation(s.sor, 1000, 2900);
  assert.ok(stepped.step && Math.abs(stepped.step.stepDb - 0.3) < 0.03 && Math.abs(stepped.step.xM - 2000) < 3 * s.W, 'the unlisted splice is reported as a step');
  assert.ok(stepped.warnings.some((w) => /steps 0\.\d+ dB/.test(w)));
  // cursors given end first, and a window running off the trace
  const back = sectionAttenuation(s.sor, 1900, 100);
  assert.ok(back.attenuationDbPerKm !== null && back.fromM === 100 && back.warnings.some((w) => /end first/.test(w)));
  const off = sectionAttenuation(s.sor, -200, 1500, { allowEvents: true });
  assert.ok(off.warnings.some((w) => /runs off the trace/.test(w)) && Math.abs(off.n - (Math.floor(1500 / s.dx) + 1)) <= 1, 'only the samples on the trace');
});

// ───────────────────────── connector: loss and reflectance

test('connector: 0.5 dB with -45 dB reflectance at 1310 / 1550 nm, 100 and 30 ns, two sub-sample positions', () => {
  for (const [lambda, pulseNs] of [[1310, 100], [1550, 100], [1550, 30]] as const) {
    for (const frac of [0, 0.5]) {
      const ior = BSEngine.atLambda(BSEngine.DEFAULT_IOR, lambda);
      const dx = 10000 / Math.max(2000, Math.min(65536, Math.ceil(10000 / (BSEngine.pulseWidthM(pulseNs, ior) / 8))));
      const xc = 3000 + frac * dx;
      const s = shoot({ elements: [fiber(xc), { t: 'connector', loss: 0.5, refl: -45 }, fiber(3000), { t: 'end', refl: null }] }, { lambda, pulseNs, rangeM: 10000, avgSec: 30 });
      const tag = `${lambda}/${pulseNs}/${frac}`;
      const r = reflectance(s.sor, xc, { peakFactor: s.pf });
      checkText(r, 'reflectance');
      assert.ok(!r.saturated && r.bound === null);
      // tolerance 0.3 dB: noiseless shots read 0.06 to 0.19 dB low here (the simulator's sampled peak
      // under its own fine-grid peak factor, and backscatter after the loss under the peak); noise
      // adds under 0.01 dB (reflSeDb).
      assert.ok(Math.abs(r.reflDb! - -45) <= 0.3, `${tag}: R ${r.reflDb}`);
      assert.ok(r.peakM! > xc && r.peakM! < xc + 2 * s.W, `${tag}: peak after the event start`);
      // the formula, step by step: B + 10 log10(D) + 10 log10(10^(H/5) - 1) - 10 log10(pf)
      const H = r.heightDb!;
      const expect = s.sor.fixed.backscatterCoefDb + 10 * Math.log10(pulseNs) + 10 * Math.log10(Math.pow(10, H / 5) - 1) - 10 * Math.log10(s.pf);
      assert.ok(Math.abs(expect - r.reflDb!) < 0.002, `${tag}: formula ${expect} vs ${r.reflDb}`);
      // without the receiver calibration the plain formula reads 10 log10(pf) lower
      const plain = reflectance(s.sor, xc);
      assert.ok(Math.abs(plain.reflDb! - r.reflDb! - 10 * Math.log10(s.pf)) < 2e-3, `${tag}: peak factor`);
      const l = spliceLoss(s.sor, xc);
      assert.ok(Math.abs(l.lossDb! - 0.5) <= 4 * l.lossSeDb! + 0.01, `${tag}: loss ${l.lossDb} +/- ${l.lossSeDb}`);
      const e = measureEventAt(s.sor, xc, { peakFactor: s.pf });
      assert.equal(e.type, 'reflective');
      assert.equal(e.reflDb, r.reflDb);
      assert.ok(e.steps.some((q) => q.step.startsWith('reflectance: ')) && e.steps.some((q) => q.step.startsWith('loss: ')));
    }
  }
});

test('weak reflection (-60 dB, 0.3 dB loss): found, within 0.4 dB (reads low: backscatter after the loss sits under the peak)', () => {
  const s = shoot({ elements: [fiber(3000), { t: 'connector', loss: 0.3, refl: -60 }, fiber(3000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30 });
  const r = reflectance(s.sor, 3000, { peakFactor: s.pf });
  assert.ok(r.reflDb !== null && r.heightDb! > 1 && r.heightDb! < 3, `H ${r.heightDb}`);
  assert.ok(r.reflDb! <= -60 + 0.05 && r.reflDb! >= -60.4, `R ${r.reflDb}`);
});

// ───────────────────────── saturation

test('saturated reflection: flat top detected, reflectance a lower bound, loss read past the recovery tail', () => {
  const s = shoot({ elements: [fiber(3000), { t: 'connector', loss: 0.4, refl: -20 }, fiber(3000), { t: 'end', refl: -14 }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30 });
  const r = reflectance(s.sor, 3000);
  checkText(r, 'saturated');
  assert.ok(r.saturated && r.bound === 'lower');
  assert.ok(r.reflDb! < -20, `clipped: reads under the true -20 dB (${r.reflDb})`);
  assert.ok(r.warnings.some((w) => /lower bound/.test(w)));
  assert.ok(step(r, /peak level/)!.note.includes('flat top'));
  const l = spliceLoss(s.sor, 3000);
  // tolerance: 4 SE + 0.01 dB; after a clipped reflection a residue of the recovery tail biases the
  // loss by a few thousandths of a dB (measured over 8 seeds: -0.002 dB)
  assert.ok(Math.abs(l.lossDb! - 0.4) <= 4 * l.lossSeDb! + 0.01, `loss ${l.lossDb} +/- ${l.lossSeDb}`);
  assert.ok(l.right!.fromM - 3000 > 3 * s.W, 'the right window starts past the tail');
  const e = measureEventAt(s.sor, 3000);
  assert.ok(e.type === 'reflective' && e.saturated && e.flags.includes('reflectance-lower-bound') && e.flags.includes('saturated'));
  // the open connector at the far end: an end, reflectance a lower bound, no loss
  const end = measureEventAt(s.sor, s.truth[s.truth.length - 1].x);
  assert.equal(end.type, 'end');
  assert.equal(end.lossDb, null);
  assert.ok(end.saturated && end.reflDb! < -14);
  // a section across the clipped reflection is refused
  assert.match(sectionAttenuation(s.sor, 2500, 3500).refused!, /reflective spike/);
});

// ───────────────────────── noise

test('noisy trace (1 s average, 30 ns, 30 km): the loss is still right within its larger error, and says so', () => {
  const s = shoot({ elements: [fiber(30000), { t: 'splice', loss: 0.3 }, fiber(20000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 30, rangeM: 80000, avgSec: 1, seed: 2 });
  const r = spliceLoss(s.sor, 30000);
  assert.ok(r.lossSeDb! > 0.03, `noisy: standard error ${r.lossSeDb}`);
  assert.ok(Math.abs(r.lossDb! - 0.3) <= 4 * r.lossSeDb! + 0.02, `loss ${r.lossDb} +/- ${r.lossSeDb}`);
  assert.ok(r.flags.includes('low-snr') && r.warnings.some((w) => /noise floor/.test(w)));
  const lv = levelAt(s.sor, 47000);
  assert.ok(lv.inNoise && lv.warnings.some((w) => /in the noise/.test(w)));
  assert.match(sectionAttenuation(s.sor, 55000, 70000).refused!, /noise/);
  // a cursor past the end
  const past = measureEventAt(s.sor, 60000);
  assert.ok(past.lossDb === null && past.flags.includes('past-end') && past.attBeforeDbPerKm === null);
});

// ───────────────────────── edge cases

test('cursors at the ends of the data and off the trace', () => {
  const s = shoot({ elements: [fiber(3000), { t: 'splice', loss: 0.2 }, fiber(2000), { t: 'end', refl: null }] }, { lambda: 1310, pulseNs: 100, rangeM: 6000, avgSec: 30 });
  const y = s.sor.data.samplesDb, n = s.sor.data.n, xLast = (n - 1) * s.dx;
  const first = levelAt(s.sor, 0);
  assert.ok(Math.abs(first.levelDb! - y[0]) < 1e-3 && first.warnings.some((w) => /cut by the end of the data/.test(w)));
  const last = levelAt(s.sor, xLast);
  assert.ok(Math.abs(last.levelDb! - y[n - 1]) < 1e-3);
  const mid = levelAt(s.sor, 1000.5 * s.dx);
  assert.ok(Math.abs(mid.levelDb! - 0.5 * (y[1000] + y[1001])) < 1e-4, 'linear interpolation between samples');
  const off = levelAt(s.sor, xLast + 50);
  assert.ok(off.levelDb === null && off.sampleIndex === null && off.warnings.some((w) => /off the trace/.test(w)));
  assert.match(spliceLoss(s.sor, -20).reason!, /off the trace/);
  assert.match(spliceLoss(s.sor, xLast - 2 * s.dx).reason!, /end of the data|noise/);
  const front = spliceLoss(s.sor, 8);
  assert.match(front.reason!, /front dead zone/);
  assert.equal(front.lossDb, null);
  const swapped = twoPointLoss(s.sor, 2500, 500);
  assert.ok(swapped.aM === 500 && swapped.lossDb! > 0 && swapped.warnings.some((w) => /was after cursor B/.test(w)));
  const across = twoPointLoss(s.sor, 2500, 3500);
  assert.ok(across.eventsBetween === 1 && Math.abs(across.lossDb! - (0.2 + 0.33)) < 0.02, `2-point across the splice ${across.lossDb}`);
  // windows given by hand, one of them off the trace
  const given = spliceLoss(s.sor, 3000, { left: [2900, 2980], right: [3040, xLast + 500] });
  assert.ok(given.flags.includes('windows-given') && given.warnings.some((w) => /runs off the trace/.test(w)));
  const good = spliceLoss(s.sor, 3000, { left: [2850, 2980], right: [3040, 3200] });
  assert.ok(Math.abs(good.lossDb! - 0.2) <= 4 * good.lossSeDb! + 0.01 && Math.abs(good.left!.fromM - 2850) <= s.dx);
});

test('events closer together than the windows: shrunk windows, or measured as one event', () => {
  for (const [gap, expectCombined] of [[25, true], [90, false]] as const) {
    const s = shoot({ elements: [fiber(2000), { t: 'splice', loss: 0.2 }, fiber(gap), { t: 'splice', loss: 0.3 }, fiber(3000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30 });
    const a = spliceLoss(s.sor, s.truth[0].x), b = spliceLoss(s.sor, s.truth[1].x);
    if (expectCombined) {
      // 25 m < the 28 m right gap: no clean window between them
      assert.ok(a.flags.includes('combined-with-next') && b.flags.includes('combined-with-previous'), `${gap} m: ${a.flags} / ${b.flags}`);
      for (const r of [a, b]) assert.ok(Math.abs(r.lossDb! - 0.5) <= 4 * r.lossSeDb! + 0.015, `${gap} m combined ${r.lossDb}`);
      assert.ok(a.warnings.some((w) => /includes both/.test(w)));
    } else {
      assert.ok(a.flags.includes('windows-shrunk') && b.flags.includes('windows-shrunk'), `${gap} m: ${a.flags} / ${b.flags}`);
      assert.ok(Math.abs(a.lossDb! - 0.2) <= 4 * a.lossSeDb! + 0.02, `first ${a.lossDb} +/- ${a.lossSeDb}`);
      assert.ok(Math.abs(b.lossDb! - 0.3) <= 4 * b.lossSeDb! + 0.02, `second ${b.lossDb} +/- ${b.lossSeDb}`);
      assert.ok(a.right!.toM < s.truth[1].x && b.left!.fromM > s.truth[0].x, 'each window stays between the two');
    }
  }
  // an event the file does not list, 70 m after a splice: found in the right window, which is cut before it
  const u = shoot({ elements: [fiber(2000), { t: 'splice', loss: 0.3 }, fiber(70), { t: 'connector', loss: 0.3, refl: -40 }, fiber(3000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30 }, { table: 'none' });
  const r = spliceLoss(u.sor, 2000);
  assert.ok(r.flags.includes('windows-shrunk') && r.warnings.some((w) => /not in the event list/.test(w)), `${r.flags}`);
  assert.ok(r.right!.toM < 2070, `right window ends before the unlisted connector (${r.right!.toM})`);
  assert.ok(Math.abs(r.lossDb! - 0.3) <= 4 * r.lossSeDb! + 0.02, `unlisted neighbour: ${r.lossDb} +/- ${r.lossSeDb}`);
  // the same with the neighbour passed in (as the page would, from the analysis)
  const n = spliceLoss(u.sor, 2000, { neighbors: [0, 2070] });
  assert.ok(n.right!.toM < 2070 && Math.abs(n.lossDb! - 0.3) <= 4 * n.lossSeDb! + 0.02);
  // unlisted and too close (25 m) to fit a window before it: measured past it, as one event
  const v = shoot({ elements: [fiber(2000), { t: 'splice', loss: 0.3 }, fiber(25), { t: 'connector', loss: 0.3, refl: -40 }, fiber(3000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30 }, { table: 'none' });
  const rv = spliceLoss(v.sor, 2000);
  assert.ok(rv.flags.includes('combined-with-next') && rv.right!.fromM > 2025, `${rv.flags} ${rv.right?.fromM}`);
  assert.ok(Math.abs(rv.lossDb! - 0.6) <= 4 * rv.lossSeDb! + 0.02, `combined with the unlisted connector: ${rv.lossDb}`);
});

test('gainer: a splice onto fiber that backscatters more reads negative, typed gain, no false reflection', () => {
  const s = shoot({ elements: [fiber(3000, { type: 'G652D' }), { t: 'splice', loss: 0.05 }, fiber(3000, { type: 'G657A1' }), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30 });
  const apparent = s.truth[0].apparent; // 0.05 + (-81.7 - -81.1) / 2 = -0.25 dB
  assert.ok(apparent < -0.2);
  const e = measureEventAt(s.sor, 3000);
  assert.equal(e.type, 'gain');
  assert.ok(Math.abs(e.lossDb! - apparent) <= 4 * e.lossSeDb! + 0.01, `gainer ${e.lossDb} vs ${apparent}`);
  assert.equal(e.reflDb, null, 'the step up is not a reflection');
  assert.ok(e.warnings.some((w) => /gainer/.test(w)));
});

test('end of fiber: a hand-added event at a break is an end with no loss', () => {
  const s = shoot({ elements: [fiber(4000), { t: 'break', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30 });
  const e = measureEventAt(s.sor, 4000);
  assert.equal(e.type, 'end');
  assert.equal(e.lossDb, null);
  assert.ok(e.flags.includes('end-of-fiber') && Math.abs(e.attBeforeDbPerKm! - 0.19) < 0.01);
  assert.match(e.splice.reason!, /noise/);
});

// ───────────────────────── ORL

/**
 * Closed form for a section [a, b] of G.652.D fiber with one connector (reflectance R, loss A) at c,
 * referenced to the power at a: backscatter 10^(B/10) / W1 x integral of T2 (W1 = pulse width of a
 * 1 ns pulse in display metres) plus R x T2 at the connector, T2 = two-way transmission from a.
 */
function orlTruth(lambda: number, a: number, c: number, b: number, R: number, A: number): number {
  const att = G652_ATT[lambda], B = BSEngine.atLambda(BSEngine.DEFAULT_BSC, lambda);
  const W1 = BSEngine.pulseWidthM(1, BSEngine.atLambda(BSEngine.DEFAULT_IOR, lambda));
  const k = (att * Math.LN10) / 5000; // two-way, per metre
  const I = (L: number) => (1 - Math.exp(-k * L)) / k;
  const Tc = Math.exp(-k * (c - a)), TA = Math.pow(10, -A / 5);
  return -10 * Math.log10((Math.pow(10, B / 10) / W1) * (I(c - a) + TA * Tc * I(b - c)) + Math.pow(10, R / 10) * Tc);
}

test('ORL over a section with a -45 dB connector matches the closed form at 1310 and 1550 nm', () => {
  for (const lambda of [1310, 1550]) {
    const s = shoot({ elements: [fiber(3000), { t: 'connector', loss: 0.5, refl: -45 }, fiber(3000), { t: 'end', refl: -14.7 }] }, { lambda, pulseNs: 100, rangeM: 10000, avgSec: 30 });
    const r = orl(s.sor, 500, 5500);
    checkText(r, 'orl');
    const truth = orlTruth(lambda, 500, 3000, 5500, -45, 0.5);
    // tolerance 0.05 dB: the reference level's standard error (x 2 for 10 log) is under 0.001 dB here,
    // the backscatter coefficient is stored exactly, and the half-pulse smear at the edges cancels
    assert.ok(Math.abs(r.orlDb! - truth) <= 0.05, `${lambda}: ORL ${r.orlDb} vs ${truth.toFixed(3)}`);
    assert.equal(r.bound, null);
    assert.ok(step(r, /^ORL = /)!.value === r.orlDb && step(r, /scale offset/));
    // the result moves 1:1 (inversely) with the backscatter coefficient
    const hi = orl(s.sor, 500, 5500, { bscDb: s.sor.fixed.backscatterCoefDb + 1 });
    assert.ok(Math.abs(hi.orlDb! - (r.orlDb! - 1)) < 2e-3, 'B + 1 dB -> ORL - 1 dB');
    // through the clipped far-end reflection: an upper bound, above the truth
    const sat = orl(s.sor, 500, 6100);
    const tEnd = -10 * Math.log10(Math.pow(10, -truth / 10) + Math.pow(10, -14.7 / 10) * Math.pow(10, -(2 * (G652_ATT[lambda] * 5.5 + 0.5)) / 10));
    assert.ok(sat.bound === 'upper' && sat.orlDb! >= tEnd, `saturated: ${sat.orlDb} >= ${tEnd.toFixed(2)}`);
    // Anritsu's "Origin" convention: the incident power from the start of the trace
    const origin = orl(s.sor, 0, 5500, { referenceM: 0 });
    assert.ok(origin.orlDb !== null && origin.orlDb < r.orlDb!, 'more fiber, more return');
  }
});

test('ORL returns null with the reason when the trace cannot set the power scale', () => {
  const s = shoot({ elements: [fiber(3000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 8000, avgSec: 30 });
  const noise = orl(s.sor, 4000, 7000);
  assert.equal(noise.orlDb, null);
  assert.match(noise.reason!, /noise/);
  const off = orl(s.sor, 100, 2000, { referenceM: 20000 });
  assert.equal(off.orlDb, null);
  assert.match(off.reason!, /off the trace/);
  const none = orl(s.sor, 90000, 95000);
  assert.match(none.reason!, /no samples/);
});

// ───────────────────────── unit settings

test('implausible backscatter coefficient in the file: the fiber default is used and flagged', () => {
  const s = shoot({ elements: [fiber(3000), { t: 'connector', loss: 0.5, refl: -45 }, fiber(3000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 30, bsc: -60 });
  assert.equal(s.sor.fixed.backscatterCoefDb, -60);
  const r = reflectance(s.sor, 3000, { peakFactor: s.pf });
  assert.ok(r.bscAssumed && r.bscDb === -81.7 && r.warnings.some((w) => /backscatter coefficient in the file/.test(w)));
  assert.ok(Math.abs(r.reflDb! - -45) <= 0.3, `corrected R ${r.reflDb}`);
  const given = reflectance(s.sor, 3000, { peakFactor: s.pf, bscDb: -81.7 });
  assert.ok(!given.bscAssumed && Math.abs(given.reflDb! - r.reflDb!) < 1e-6);
  const e = measureEventAt(s.sor, 3000, { peakFactor: s.pf });
  assert.ok(e.flags.includes('reflectance-corrected-for-bc'));
});

test('undersampled trace (spacing over half the pulse width): reflectance warns that the peak can be missed', () => {
  const s = shoot({ elements: [fiber(3000), { t: 'connector', loss: 0.5, refl: -45 }, fiber(3000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 30, rangeM: 10000, avgSec: 30, points: 2000 });
  assert.ok(s.dx > s.W / 2);
  const r = reflectance(s.sor, 3000);
  assert.ok(r.warnings.some((w) => /more than half the pulse width/.test(w)));
  assert.ok(r.reflDb === null || r.reflDb < -45 + 0.3, 'a missed peak reads low, never high');
});

// ───────────────────────── determinism, text, helpers

test('deterministic: same file, same answer; no randomness in the module', () => {
  const link = { elements: [fiber(2000), { t: 'connector', loss: 0.4, refl: -40 }, fiber(3000), { t: 'end', refl: null }] };
  const a = shoot(link, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 10 });
  const b = shoot(link, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 10 });
  assert.deepEqual(measureEventAt(a.sor, 2000), measureEventAt(b.sor, 2000));
  assert.deepEqual(orl(a.sor, 100, 4900), orl(b.sor, 100, 4900));
  assert.deepEqual(measureEventAt(a.sor, 2000), measureEventAt(a.sor, 2000), 'repeat calls agree (the per-file cache changes nothing)');
  for (const f of readdirSync(join(here, '..', 'src', 'measure'))) {
    const src = readFileSync(join(here, '..', 'src', 'measure', f), 'utf8');
    assert.ok(!/Math\.random|Date\.now|new Date/.test(src), `${f}: no randomness or clock`);
  }
});

test('no em dash in the module, its doc, this test, or any result text', () => {
  const files = readdirSync(join(here, '..', 'src', 'measure')).map((f) => join(here, '..', 'src', 'measure', f))
    .concat([join(here, '..', 'docs', 'measurements.md'), fileURLToPath(import.meta.url)]);
  for (const f of files) assert.ok(!readFileSync(f, 'utf8').includes(EM_DASH), `${f}: em dash`);
  const s = shoot({ elements: [fiber(2000), { t: 'connector', loss: 0.4, refl: -20 }, fiber(500), { t: 'splice', loss: 0.2 }, fiber(2000), { t: 'end', refl: -14 }] }, { lambda: 1550, pulseNs: 100, rangeM: 10000, avgSec: 3 });
  for (const x of [-10, 0, 5, 2000, 2500, 4500, 4600, 8000]) {
    for (const r of [levelAt(s.sor, x), spliceLoss(s.sor, x), reflectance(s.sor, x), measureEventAt(s.sor, x), twoPointLoss(s.sor, x, x + 500), sectionAttenuation(s.sor, x, x + 400), orl(s.sor, x, x + 1000)]) checkText(r, `x ${x}`);
  }
});

test('nearest-event helpers', () => {
  const evs = [{ xM: 0 }, { xM: 1000 }, { xM: 2500 }];
  assert.deepEqual(nearestEvent(evs, 1400), { event: evs[1], index: 1, distanceM: 400 });
  assert.equal(nearestEvent(evs, 1800, 100), null);
  assert.deepEqual(eventsAround(evs, 1000), { before: evs[0], after: evs[2] });
  assert.deepEqual(eventsAround(evs, 3000), { before: evs[2], after: null });
  const s = shoot({ elements: [fiber(2000), { t: 'end', refl: null }] }, { lambda: 1550, pulseNs: 100, rangeM: 4000, avgSec: 3 });
  assert.ok(Math.abs(resolutionM(s.sor) - (MEASURE_DEFAULTS.selfPulses * s.W + 2 * s.dx)) < 0.01);
});

test('measureEventAt is TraceEvent-shaped (the caller adds id, source and index)', () => {
  const s = shoot({ elements: [fiber(2000), { t: 'connector', loss: 0.4, refl: -45 }, fiber(2000), { t: 'end', refl: null }] }, { lambda: 1310, pulseNs: 100, rangeM: 6000, avgSec: 10 });
  const m = measureEventAt(s.sor, 2000);
  const ev: TraceEvent = { id: 'man-1', source: 'sor', index: 1, xM: m.xM, type: m.type, lossDb: m.lossDb, reflDb: m.reflDb, saturated: m.saturated, attBeforeDbPerKm: m.attBeforeDbPerKm, flags: m.flags };
  assert.equal(ev.type, 'reflective');
  assert.ok(Math.abs(ev.lossDb! - 0.4) < 0.02 && Math.abs(ev.reflDb! - -45) < 0.5);
  assert.ok(m.splice && m.reflectance && m.section);
});

// ───────────────────────── public sample files (robustness and agreement with the OTDRs' own tables)

test('public sample .sor files: every OTDR event measures without throwing; ends are ends; losses and reflectances agree with the tables', () => {
  const dir = join(here, 'fixtures', 'sor');
  const diffs: number[] = [];
  const rows: string[] = [];
  let refl = 0;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sor')).sort()) {
    const sor = parseSor(new Uint8Array(readFileSync(join(dir, f))));
    const bscShift = sor.fixed.backscatterCoefDb >= -90 && sor.fixed.backscatterCoefDb <= -70 ? 0 : BSEngine.atLambda(BSEngine.DEFAULT_BSC, sor.general.wavelengthNm) - sor.fixed.backscatterCoefDb;
    for (const ev of sor.events) {
      const m = measureEventAt(sor, ev.distanceM);
      checkText(m, f);
      for (const v of [m.lossDb, m.reflDb, m.attBeforeDbPerKm]) assert.ok(v === null || Number.isFinite(v), `${f}: finite values`);
      if (ev.isEnd && !/hrd/.test(f)) assert.equal(m.type, 'end', `${f} ${ev.distanceM}: the OTDR's end is an end`);
      const clean = !m.flags.some((x) => /combined|unmeasurable|possible-event|slopes-differ|not-settled|past-end|end-of-fiber/.test(x));
      if (!ev.isEnd && clean && m.lossDb !== null && ev.spliceLossDb !== null && ev.distanceM > 1) {
        diffs.push(Math.abs(m.lossDb - ev.spliceLossDb));
        rows.push(`${f} ${ev.distanceM.toFixed(1)} m: table ${ev.spliceLossDb.toFixed(3)} ours ${m.lossDb.toFixed(3)} +/- ${m.lossSeDb}`);
      }
      // (left out: the front, with no backscatter before it, so both tools read it differently; and
      // table values under -65 dB, where OTDRs reach their limit, about -70 dB per the VeEX note)
      const x0 = (sor.data as SorFile['data'] & { offsetM?: number }).offsetM ?? 0;
      const front = ev.distanceM - x0 < 2 * (299.792458e-3 * sor.fixed.pulseWidthsNs[0]) / (2 * sor.fixed.groupIndex) + 1;
      if (ev.reflectanceDb !== null && m.reflDb !== null && !m.saturated && ev.kind !== 'saturated' && !front && !m.flags.includes('low-snr') && ev.reflectanceDb >= -65) {
        refl++;
        assert.ok(Math.abs(m.reflDb - (ev.reflectanceDb + bscShift)) <= 1.0, `${f} ${ev.distanceM}: reflectance ${m.reflDb} vs table ${ev.reflectanceDb} (+${bscShift.toFixed(1)})`);
      }
    }
  }
  diffs.sort((p, q) => p - q);
  const med = diffs[diffs.length >> 1];
  console.log(`\nloss vs the OTDRs' own tables (clean events): median |diff| ${med.toFixed(3)} dB over ${diffs.length}\n` + rows.join('\n'));
  assert.ok(diffs.length >= 15 && med <= 0.03, `median loss difference ${med}`);
  assert.ok(diffs[Math.floor(0.9 * (diffs.length - 1))] <= 0.1, '90 % within 0.1 dB');
  assert.ok(refl >= 15, 'reflectances compared: ' + refl);
});

test('public sample .sor files: ORL agrees with the value the OTDR stored, over the same range', () => {
  const dir = join(here, 'fixtures', 'sor');
  const load = (f: string) => parseSor(new Uint8Array(readFileSync(join(dir, f))));
  const W = (s: SorFile) => (299.792458e-3 * s.fixed.pulseWidthsNs[0]) / (2 * s.fixed.groupIndex);
  // (vendors differ on the end reflection: the EXFO FTB and OptixS files stop before it, the EXFO
  // MaxTester includes it; the range end below follows each file)
  for (const [f, pastEnd, tol] of [['sample1310_lowDR.sor', false, 0.1], ['example4-exfo-ftb4ftbx730c-mfdgainer-1550nm.sor', false, 0.25], ['example4-exfo-ftb4ftbx730c-mfdgainer-1310nm.sor', false, 0.35], ['example2-exfo-maxtester730c.sor', true, 0.15]] as const) {
    const s = load(f);
    const es = s.eventSummary;
    const r = orl(s, es.orlStartM!, es.orlEndM! + (pastEnd ? 3 * W(s) + 10 : 0));
    assert.ok(r.orlDb !== null && Math.abs(r.orlDb - es.orlDb!) <= tol, `${f}: ORL ${r.orlDb} vs stored ${es.orlDb}`);
  }
});

test('isGainerReading: a negative loss counts as a gainer only beyond its own noise (2 SE, at least 0.01 dB)', async () => {
  const { isGainerReading } = await import('../src/measure/measure.js');
  assert.equal(isGainerReading(-0.16, 0.0006), true);
  assert.equal(isGainerReading(-0.07, 0.0006), true);
  assert.equal(isGainerReading(-0.005, 0.0001), false, 'under 0.01 dB');
  assert.equal(isGainerReading(-0.02, 0.02), false, 'within 2 SE of zero');
  assert.equal(isGainerReading(0.2, 0.001), false);
  assert.equal(isGainerReading(null, 0.001), false);
});
