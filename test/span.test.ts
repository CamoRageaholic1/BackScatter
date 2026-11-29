/**
 * Span definition, limit profiles and pass / fail grading. Simulated single-mode traces (1310 / 1550
 * nm, BSEngine.simulate -> traceToSor -> parseSor -> analyzeTrace) with known truth, and synthetic
 * AnalyzedTrace objects for multimode (the engine simulates single-mode wavelengths only).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BSEngine } from '../src/engine.js';
import { analyzeTrace, traceToSor } from '../src/trace/analyze.js';
import { applyLabels } from '../src/trace/labels.js';
import { parseSor } from '../src/sor/parse.js';
import type { AnalyzedTrace, SorFile, TraceEvent } from '../src/contract.js';
import { defineSpan, SpanError, type Span } from '../src/span/span.js';
import { grade, type Check, type GradeResult } from '../src/span/grade.js';
import { attenuationLimit, checkProfile, CITATIONS, DEFAULT_PROFILE_ID, listProfiles, modeForWavelength, ProfileError, PROFILES, resolveProfile, sourceText, type Limit, type Profile } from '../src/span/profiles.js';

const here = dirname(fileURLToPath(import.meta.url));
const EM = String.fromCharCode(0x2014); // the em dash, never written literally
const OSP = PROFILES['tia-568.3-e-osp'];
const ISP = PROFILES['tia-568.3-e-isp'];
const ISO_OS2 = PROFILES['iso-iec-14763-3-os2'];

type Link = { elements: Array<Record<string, unknown>> };
interface Shot { res: any; sor: SorFile; t: AnalyzedTrace; att: number }
const cache = new Map<string, Shot>();
function shoot(link: Link, settings: Record<string, unknown>): Shot {
  const key = JSON.stringify([link, settings]);
  if (!cache.has(key)) {
    const res = BSEngine.simulate(link, { avgSec: 30, seed: 7, ...settings });
    const sor = parseSor(traceToSor(res));
    const t = analyzeTrace(sor);
    const lam = settings.lambda as number;
    cache.set(key, { res, sor, t, att: BSEngine.FIBER_TYPES.G652D.att[lam] });
  }
  return cache.get(key)!;
}
/** Truth span loss from the simulation: event losses in [a, b] plus the fiber attenuation over b - a. */
function truthLoss(s: Shot, a: number, b: number, attDbPerKm = s.att): number {
  const ev = (s.res.truth.events as Array<{ x: number; loss: number | null }>).filter((e) => e.loss !== null && e.x >= a - 1 && e.x <= b + 1);
  return ev.reduce((acc, e) => acc + (e.loss as number), 0) + (attDbPerKm * (b - a)) / 1000;
}
const byName = (g: GradeResult, name: string, eventId?: string) => g.checks.filter((c) => c.name === name && (eventId === undefined || c.eventId === eventId));
const evCheck = (g: GradeResult, eventId: string, name: string): Check | undefined => g.events.find((e) => e.eventId === eventId)?.checks.find((c) => c.name === name);
const noEm = (x: unknown) => assert.ok(!JSON.stringify(x).includes(EM), 'no em dash in output');

// launch 300 m | 0.3 dB connector | 4 km | 0.1 dB splice | 3 km | 0.9 dB connector | 2 km | 0.4 dB connector | 300 m receive | open end
const FULL: Link = { elements: [
  { t: 'fiber', len: 300 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 4000 }, { t: 'splice', loss: 0.1 },
  { t: 'fiber', len: 3000 }, { t: 'connector', loss: 0.9, refl: -45 },
  { t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.4, refl: -48 },
  { t: 'fiber', len: 300 }, { t: 'end', refl: -14.7 },
] };
const full = (lambda: number) => shoot(FULL, { lambda, pulseNs: 30, rangeM: 20000 });

// ───────────────────────────── span

test('defineSpan with launch and receive cables: level and sum methods match the simulated truth at 1310 and 1550 nm', () => {
  for (const lambda of [1310, 1550]) {
    const s = full(lambda);
    const sp = defineSpan(s.t, { sor: s.sor, receiveStart: 'sor-5', groupIndex: 1.4682 });
    assert.equal(sp.start.eventId, 'sor-2');
    assert.equal(sp.start.source, 'engine');
    assert.ok(sp.start.cable && sp.end.cable);
    assert.equal(sp.end.eventId, 'sor-5');
    assert.ok(Math.abs(sp.start.xM - 300) < 1 && Math.abs(sp.end.xM - 9300) < 1, `span ${sp.start.xM} to ${sp.end.xM}`);
    assert.ok(Math.abs(sp.lengthM - 9000) < 1);
    const expFiber = (sp.lengthM * s.t.meta.ior) / 1.4682;
    assert.ok(Math.abs(sp.fiberLengthM! - expFiber) < 1e-6, 'fiber length = display x IOR / group index');
    const truthWith = truthLoss(s, 300, 9300);
    const truthFiber = truthWith - 0.3 - 0.4;
    assert.ok(sp.loss.includesLaunchConnector && sp.loss.includesReceiveConnector);
    assert.ok(Math.abs(sp.loss.levelDb! - truthWith) < 0.05, `${lambda}: level ${sp.loss.levelDb} vs truth ${truthWith}`);
    assert.ok(Math.abs(sp.loss.sumDb! - truthWith) < 0.05, `${lambda}: sum ${sp.loss.sumDb} vs truth ${truthWith}`);
    assert.ok(Math.abs(sp.loss.fiberOnlyLevelDb! - truthFiber) < 0.05, `${lambda}: fiber only ${sp.loss.fiberOnlyLevelDb} vs ${truthFiber}`);
    assert.ok(Math.abs(sp.loss.launchConnector!.levelDb! - 0.3) < 0.05 && Math.abs(sp.loss.receiveConnector!.levelDb! - 0.4) < 0.05, 'end connectors measured from the fits either side');
    assert.ok(Math.abs(sp.loss.differenceDb!) < 0.05);
    assert.deepEqual(sp.events.map((e) => e.id), ['sor-3', 'sor-4']);
    assert.deepEqual(sp.excluded.map((x) => x.event.id).sort(), ['sor-1', 'sor-6']);
    assert.ok(/receive cable/.test(sp.excluded.find((x) => x.event.id === 'sor-6')!.why));
    assert.equal(sp.sections.length, 3);
    assert.ok(sp.sections.every((x) => x.attSource === 'otdr' && Math.abs(x.attDbPerKm! - s.att) < 0.01));
    assert.equal(sp.warnings.length, 0, sp.warnings.join(' | '));
    // worked steps carry every number
    for (const name of ['Span start', 'Span end', 'Span length (display)', 'Span length (fiber)', 'Span loss, end to end (level)', 'Span loss, fiber only (level)', 'Span loss, sum', 'Event losses inside the span']) {
      assert.ok(sp.steps.some((x) => x.step === name), 'step ' + name);
    }
    noEm(sp);
  }
});

test('defineSpan: distances snap to the nearest event; a receive cable length places the receive start; a distance with no event is a marker', () => {
  const s = full(1550);
  const a = defineSpan(s.t, { sor: s.sor, launchEnd: 302, receiveStart: 9296 });
  assert.equal(a.start.eventId, 'sor-2');
  assert.equal(a.start.source, 'option-distance');
  assert.equal(a.end.eventId, 'sor-5');
  const b = defineSpan(s.t, { sor: s.sor, receiveCableM: 300 });
  assert.equal(b.end.eventId, 'sor-5');
  assert.equal(b.end.source, 'option-length');
  assert.ok(b.steps.some((x) => x.step === 'Receive cable start'));
  const c = defineSpan(s.t, { sor: s.sor, launchEnd: 150, receiveStart: 'sor-5' });
  assert.equal(c.start.eventId, null);
  assert.equal(c.start.xM, 150);
  assert.ok(c.warnings.some((w) => /No event within .* launch cable end/.test(w)));
  // the 0.3 dB connector at 300 m is now inside the span
  assert.ok(c.events.some((e) => e.id === 'sor-2'));
  assert.ok(Math.abs(c.loss.levelDb! - truthLoss(s, 150, 9300)) < 0.06, `marker start: level ${c.loss.levelDb}`);
});

test('defineSpan without a receive cable ends at the far end; without a launch cable starts at the front panel (both warned, connectors left out)', () => {
  const s = full(1550);
  const noRx = defineSpan(s.t, { sor: s.sor });
  assert.equal(noRx.end.source, 'far-end');
  assert.equal(noRx.end.cable, false);
  assert.equal(noRx.receiveEvent, null);
  assert.equal(noRx.loss.includesReceiveConnector, false);
  assert.ok(noRx.warnings.some((w) => /No receive cable/.test(w)));
  assert.ok(Math.abs(noRx.loss.levelDb! - truthLoss(s, 300, 9600)) < 0.06, 'launch end to the far end, the 0.4 dB connector is now inside');
  assert.ok(noRx.events.some((e) => e.id === 'sor-5'));

  const link: Link = { elements: [{ t: 'fiber', len: 4000 }, { t: 'splice', loss: 0.2 }, { t: 'fiber', len: 3000 }, { t: 'end', refl: -40 }] };
  for (const lambda of [1310, 1550]) {
    const n = shoot(link, { lambda, pulseNs: 30, rangeM: 20000 });
    assert.equal(n.t.launch.detected, false);
    const sp = defineSpan(n.t, { sor: n.sor });
    assert.equal(sp.start.source, 'front');
    assert.equal(sp.start.cable, false);
    assert.equal(sp.launchEvent, null);
    assert.ok(!sp.loss.includesLaunchConnector && !sp.loss.includesReceiveConnector);
    assert.ok(sp.warnings.some((w) => /No launch cable/.test(w)) && sp.warnings.some((w) => /No receive cable/.test(w)));
    const truth = truthLoss(n, 0, 7000);
    assert.ok(Math.abs(sp.loss.levelDb! - truth) < 0.08, `${lambda}: level ${sp.loss.levelDb} vs truth ${truth}`);
    assert.ok(Math.abs(sp.loss.sumDb! - truth) < 0.08, `${lambda}: sum ${sp.loss.sumDb} vs truth ${truth}`);
    assert.equal(sp.loss.launchConnector, null);
  }
});

test('defineSpan follows labels: a labeled launch end and a labeled far end', () => {
  // a 60 m launch is under the engine's 90 m launch detection, so only a label finds it
  const link: Link = { elements: [{ t: 'fiber', len: 60 }, { t: 'connector', loss: 0.35, refl: -48 }, { t: 'fiber', len: 3000 }, { t: 'splice', loss: 0.15 }, { t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 1000 }, { t: 'end', refl: -14.7 }] };
  const s = shoot(link, { lambda: 1310, pulseNs: 10, rangeM: 10000 });
  assert.equal(s.t.launch.detected, false, 'not detected on its own');
  const conn = s.t.events.find((e) => Math.abs(e.xM - 60) < 2)!;
  const mid = s.t.events.find((e) => Math.abs(e.xM - 5060) < 3)!;
  assert.ok(conn && mid, 'events at 60 m and 5,060 m');
  const lab = applyLabels(s.t, { [conn.id]: 'launch', [mid.id]: 'end' });
  const sp = defineSpan(lab, { sor: s.sor });
  assert.equal(sp.start.source, 'label');
  assert.equal(sp.start.eventId, conn.id);
  assert.equal(sp.end.source, 'label');
  assert.equal(sp.end.eventId, mid.id);
  assert.equal(sp.end.cable, false);
  assert.ok(sp.excluded.some((x) => /Past the far end/.test(x.why)), 'events after the labeled end are out');
  assert.ok(Math.abs(sp.loss.levelDb! - truthLoss(s, 60, 5060) + 0.3) < 0.06, `level ${sp.loss.levelDb}`);
  // the same connector as a receive start by id, with the real far end after it
  const sp2 = defineSpan(lab, { sor: s.sor, receiveStart: mid.id });
  assert.equal(sp2.end.cable, false, 'a receive start at the (labeled) far end is not a receive cable');
});

test('defineSpan and grade: the trace ends before the receive cable (a break inside the span) fails continuity', () => {
  const s = full(1550);
  const ok = grade(s.t, defineSpan(s.t, { sor: s.sor, receiveStart: 'sor-5' }), OSP, 1550);
  assert.equal(byName(ok, 'continuity')[0].pass, true);
  const broken: Link = { elements: [{ t: 'fiber', len: 300 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 4000 }, { t: 'end', refl: -30 }] };
  const b = shoot(broken, { lambda: 1550, pulseNs: 30, rangeM: 20000 });
  const sp = defineSpan(b.t, { sor: b.sor, receiveStart: 9300 });
  assert.equal(sp.end.cable, true, 'the receive cable the tech says is there stays in the span');
  assert.ok(!sp.continuity.ok && Math.abs(sp.continuity.brokenAtM! - 4300) < 2, 'broken at 4,300 m');
  assert.equal(sp.loss.levelDb, null);
  assert.equal(sp.loss.sumDb, null);
  assert.ok(sp.warnings.some((w) => /broken/.test(w)));
  const g = grade(b.t, sp, OSP, 1550);
  const c = byName(g, 'continuity')[0];
  assert.ok(c.pass === false && /broken/.test(c.why));
  assert.equal(g.pass, false);
  assert.equal(byName(g, 'span loss vs budget')[0].pass, null, 'no span loss to grade');
  // no receive cable: continuity is not claimed either way
  assert.equal(byName(grade(b.t, defineSpan(b.t, { sor: b.sor }), OSP, 1550), 'continuity').length, 0);
});

test('defineSpan: only the sum method without samples; kept engine result works too', () => {
  const s = full(1310);
  const a = defineSpan(s.t, { receiveStart: 'sor-5' });
  assert.equal(a.loss.levelDb, null);
  assert.ok(a.loss.sumDb !== null && Math.abs(a.loss.sumDb - truthLoss(s, 300, 9300)) < 0.05);
  assert.ok(a.warnings.some((w) => /No trace samples/.test(w)));
  const kept = analyzeTrace(s.sor, { keepResult: true });
  const b = defineSpan(kept, { receiveStart: 'sor-5' });
  assert.ok(b.loss.levelDb !== null && Math.abs(b.loss.levelDb - truthLoss(s, 300, 9300)) < 0.05, 'trace.result samples');
});

test('defineSpan rejects impossible spans with plain messages', () => {
  const s = full(1550);
  assert.throws(() => defineSpan(s.t, { launchEnd: 'sor-99' }), (e: unknown) => e instanceof SpanError && /no event sor-99/.test((e as Error).message));
  assert.throws(() => defineSpan(s.t, { launchEnd: 'sor-1' }), /front panel/);
  assert.throws(() => defineSpan(s.t, { launchEnd: 'sor-5', receiveStart: 'sor-2' }), /must come after the span start/);
  assert.throws(() => defineSpan(s.t, { launchEnd: -5 }), /0 m or more/);
  assert.throws(() => defineSpan(s.t, { receiveCableM: 0 }), /more than 0\.0 m/);
  assert.throws(() => defineSpan(s.t, { groupIndex: 1.7 }), /not plausible/);
});

// ───────────────────────────── grading

test('grade: the simulated link against TIA-568.3-E OSP and ISO/IEC 14763-3 OS2: only the 0.9 dB connector fails', () => {
  for (const lambda of [1310, 1550]) {
    const s = full(lambda);
    const sp = defineSpan(s.t, { sor: s.sor, receiveStart: 'sor-5', groupIndex: 1.4682 });
    for (const p of [OSP, ISO_OS2]) {
      const g = grade(s.t, sp, p, lambda);
      assert.equal(g.pass, false);
      const failed = g.checks.filter((c) => c.pass === false);
      assert.equal(failed.length, 1, failed.map((c) => c.why).join(' | '));
      assert.equal(failed[0].eventId, 'sor-4');
      assert.equal(failed[0].name, 'connector loss');
      assert.equal(failed[0].limit, 0.75);
      assert.match(failed[0].why, /over the 0.75 dB connector limit/);
      assert.match(g.summary, /^FAIL: 1 of \d+ checks/);
      assert.deepEqual(g.events.map((e) => [e.eventId, e.position, e.gradedAs]), [['sor-2', 'launch-end', 'connector'], ['sor-3', 'inside', 'splice'], ['sor-4', 'inside', 'connector'], ['sor-5', 'receive-start', 'connector']]);
      // budget: fiber length x 0.4 + 3 connectors x 0.75 + 1 splice x 0.3
      const expBudget = (sp.fiberLengthM! / 1000) * 0.4 + 3 * 0.75 + 0.3;
      assert.ok(g.budget && Math.abs(g.budget.limitDb - expBudget) < 1e-9 && g.budget.connectors === 3 && g.budget.splices === 1);
      assert.equal(byName(g, 'span loss vs budget')[0].pass, true);
      assert.ok(byName(g, 'section attenuation').every((c) => c.pass === true));
      assert.equal(byName(g, 'span attenuation')[0].pass, true);
      assert.ok(byName(g, 'reflectance').every((c) => c.pass === true));
      if (p === ISO_OS2) {
        assert.equal(byName(g, 'launch cord length')[0].pass, true, '300 m launch >= 150 m');
        assert.equal(byName(g, 'receive cord length')[0].pass, true);
      }
      for (const c of g.checks) for (const k of ['name', 'value', 'limit', 'unit', 'pass', 'why']) assert.ok(k in c, 'check shape: ' + k);
      noEm(g);
    }
  }
});

test('grade: a clean link passes; a fiber with high attenuation fails the section limits and the budget', () => {
  const clean: Link = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.25, refl: -52 }, { t: 'fiber', len: 6000 }, { t: 'splice', loss: 0.08 }, { t: 'fiber', len: 6000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 500 }, { t: 'end', refl: -14.7 }] };
  const s = shoot(clean, { lambda: 1550, pulseNs: 100, rangeM: 40000 });
  const sp = defineSpan(s.t, { sor: s.sor, receiveCableM: 500 });
  const g = grade(s.t, sp, OSP, 1550);
  assert.equal(g.pass, true, g.reasons.join(' | '));
  assert.match(g.summary, /^PASS/);
  assert.match(g.reasons[0], /All \d+ graded checks pass/);

  const lossy: Link = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.25, refl: -52 }, { t: 'fiber', len: 6000, att: 0.6 }, { t: 'splice', loss: 0.08 }, { t: 'fiber', len: 6000, att: 0.6 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 500 }, { t: 'end', refl: -14.7 }] };
  const l = shoot(lossy, { lambda: 1550, pulseNs: 100, rangeM: 40000 });
  const lsp = defineSpan(l.t, { sor: l.sor, receiveCableM: 500 });
  const lg = grade(l.t, lsp, OSP, 1550);
  assert.equal(lg.pass, false);
  const secs = byName(lg, 'section attenuation');
  assert.ok(secs.length === 2 && secs.every((c) => c.pass === false && Math.abs(c.value! - 0.6) < 0.03), secs.map((c) => c.value).join(','));
  assert.equal(byName(lg, 'span attenuation')[0].pass, false);
  const b = byName(lg, 'span loss vs budget')[0];
  assert.equal(b.pass, false, b.why);
  assert.ok(b.value! > b.limit!);
  // inside plant: 1.0 dB/km, the same fiber passes
  const ig = grade(l.t, lsp, ISP, 1550);
  assert.ok(byName(ig, 'section attenuation').every((c) => c.pass === true));
  assert.equal(byName(ig, 'span loss vs budget')[0].pass, true);
  // budget counts from the job override the trace
  const jg = grade(l.t, lsp, ISP, 1550, { budgetCounts: { connectors: 0, splices: 0 } });
  assert.equal(jg.budget!.connectors, 0);
  assert.match(byName(jg, 'span loss vs budget')[0].why, /counts from the job/);
});

test('grade: role first: a non-reflective event labeled patch is a connector; bend, ghost, splitter and fault labels', () => {
  // a 0.5 dB non-reflective event (an APC connector reads like this) and a 0.2 dB splice
  const link: Link = { elements: [{ t: 'fiber', len: 300 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3000 }, { t: 'splice', loss: 0.5 }, { t: 'fiber', len: 3000 }, { t: 'splice', loss: 0.2 }, { t: 'fiber', len: 3000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 300 }, { t: 'end', refl: -14.7 }] };
  const s = shoot(link, { lambda: 1550, pulseNs: 30, rangeM: 20000 });
  const apc = s.t.events.find((e) => Math.abs(e.xM - 3300) < 2)!;
  const spl = s.t.events.find((e) => Math.abs(e.xM - 6300) < 2)!;
  assert.ok(apc && apc.reflDb === null && Math.abs(apc.lossDb! - 0.5) < 0.05, 'non-reflective 0.5 dB event');
  const spanOf = (t: AnalyzedTrace) => defineSpan(t, { sor: s.sor, receiveCableM: 300 });

  const plain = grade(s.t, spanOf(s.t), OSP, 1550);
  assert.equal(plain.events.find((e) => e.eventId === apc.id)!.gradedAs, 'splice');
  assert.equal(evCheck(plain, apc.id, 'splice loss')!.pass, false, 'unlabeled: over the 0.3 dB splice limit');

  const asPatch = applyLabels(s.t, { [apc.id]: 'patch' });
  const gp = grade(asPatch, spanOf(asPatch), OSP, 1550, { connectorKindByEvent: { [apc.id]: 'apc' } });
  const ev = gp.events.find((e) => e.eventId === apc.id)!;
  assert.equal(ev.gradedAs, 'connector');
  assert.equal(ev.role, 'patch');
  assert.equal(evCheck(gp, apc.id, 'connector loss')!.pass, true, 'labeled patch: within the 0.75 dB connector limit');
  const r = evCheck(gp, apc.id, 'reflectance')!;
  assert.ok(r.pass === true && r.value === null && r.limit === -55 && /non-reflective/.test(r.why), 'no reflection: under the APC limit');
  assert.equal(gp.pass, true, gp.reasons.join(' | '));

  const asBend = applyLabels(s.t, { [apc.id]: 'bend', [spl.id]: 'bend' });
  const gb = grade(asBend, spanOf(asBend), OSP, 1550);
  const big = evCheck(gb, apc.id, 'bend loss')!, small = evCheck(gb, spl.id, 'bend loss')!;
  assert.ok(big.pass === false && /fails as a bend/.test(big.why) && big.limit === 0.3);
  assert.ok(small.pass === true && /not planned plant/.test(small.why));

  const asGhost = applyLabels(s.t, { [apc.id]: 'ghost' });
  const sg = spanOf(asGhost);
  assert.ok(sg.excluded.some((x) => x.event.id === apc.id && /ghost/.test(x.why)), 'the span leaves ghosts out');
  const gg = grade(asGhost, sg, OSP, 1550);
  assert.ok(!gg.events.some((e) => e.eventId === apc.id));
  assert.equal(gg.pass, true, 'nothing else fails');

  const asSplitter = applyLabels(s.t, { [apc.id]: 'splitter' });
  const gs = grade(asSplitter, spanOf(asSplitter), OSP, 1550);
  const sc = evCheck(gs, apc.id, 'event loss')!;
  assert.ok(sc.pass === null && /no splitter loss/.test(sc.why), 'not graded without a splitter limit');
  const pon = resolveProfile({ extends: 'tia-568.3-e-osp', eventLossMaxDb: { splitter: 0.4 }, budget: { splitterDb: 0.4 } });
  const gs2 = grade(asSplitter, spanOf(asSplitter), pon, 1550);
  assert.equal(evCheck(gs2, apc.id, 'splitter loss')!.pass, false, '0.5 dB over a 0.4 dB job splitter limit');
  assert.equal(gs2.budget!.splitters, 1);

  const asFault = applyLabels(s.t, { [spl.id]: 'fault' });
  const gf = grade(asFault, spanOf(asFault), OSP, 1550);
  const fc = evCheck(gf, spl.id, 'event loss')!;
  assert.ok(fc.pass === false && /marked by hand as the fault/.test(fc.why));
  assert.equal(gf.pass, false);
  noEm([gp, gb, gg, gs, gs2, gf]);
});

test('grade: reflectance per connector kind (UPC, APC; TIA default and ISO value)', () => {
  const link: Link = { elements: [{ t: 'fiber', len: 300 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3000 }, { t: 'connector', loss: 0.3, refl: -30 }, { t: 'fiber', len: 3000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 300 }, { t: 'end', refl: -14.7 }] };
  const s = shoot(link, { lambda: 1310, pulseNs: 30, rangeM: 20000 });
  const sp = defineSpan(s.t, { sor: s.sor, receiveCableM: 300 });
  const bad = s.t.events.find((e) => Math.abs(e.xM - 3300) < 2)!;
  assert.ok(bad && Math.abs(bad.reflDb! + 30) < 1.5, 'reflective -30 dB connector');
  const g = grade(s.t, sp, OSP, 1310);
  const rc = evCheck(g, bad.id, 'reflectance')!;
  assert.ok(rc.pass === false && rc.limit === -35 && /above the -35.0 dB UPC connector limit/.test(rc.why));
  assert.equal(evCheck(g, 'sor-2', 'reflectance')!.pass, true, '-50 dB UPC passes');
  // the -50 dB connectors are over an APC limit: TIA default -55, ISO -60
  const ga = grade(s.t, sp, OSP, 1310, { connectorKind: 'apc' });
  const a2 = evCheck(ga, 'sor-2', 'reflectance')!;
  assert.ok(a2.pass === false && a2.limit === -55 && /default, not from a standard/.test(a2.source!));
  const gi = grade(s.t, sp, ISO_OS2, 1310, { connectorKind: 'apc', connectorKindByEvent: { [bad.id]: 'upc' } });
  assert.equal(evCheck(gi, 'sor-2', 'reflectance')!.limit, -60);
  assert.equal(evCheck(gi, bad.id, 'reflectance')!.limit, -35, 'per-event connector kind');
});

test('grade: a gain on a one-way trace is not failed; it asks for the bidirectional average', () => {
  // G.652.D into a lower-backscatter fiber after a splice reads as a gainer
  const link: Link = { elements: [{ t: 'fiber', len: 300 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3000 }, { t: 'splice', loss: 0.05 }, { t: 'fiber', len: 3000, bs: -79.4 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 300, bs: -79.4 }, { t: 'end', refl: -14.7 }] };
  const s = shoot(link, { lambda: 1550, pulseNs: 30, rangeM: 20000 });
  const gainEv = s.t.events.find((e) => Math.abs(e.xM - 3300) < 3)!;
  assert.ok(gainEv && gainEv.lossDb! < -0.3, 'apparent gain ' + gainEv?.lossDb);
  const sp = defineSpan(s.t, { sor: s.sor, receiveCableM: 300 });
  assert.ok(sp.warnings.some((w) => /gain of/.test(w) && /both ends/.test(w)));
  const g = grade(s.t, sp, OSP, 1550);
  const c = evCheck(g, gainEv.id, 'event loss')!;
  assert.ok(c.pass === null && /both ends/.test(c.why) && c.value! < 0);
  assert.ok(g.notes.some((n) => /bidirectional/.test(n)));
  assert.ok(!g.checks.some((x) => x.eventId === gainEv.id && x.pass === false));
});

// ───────────────────────────── multimode (synthetic traces: the engine has no 850 / 1300 nm model)

function ev(id: string, xM: number, type: TraceEvent['type'], lossDb: number | null, reflDb: number | null, att: number | null, extra: Partial<TraceEvent> = {}): TraceEvent {
  return { id, source: 'sor', index: Number(id.split('-')[1]), xM, type, lossDb, reflDb, saturated: false, attBeforeDbPerKm: att, flags: ['confirmed-by-engine'], ...extra };
}
function mmTrace(lambda: number, att: number, launchM: number, reflMid = -30): AnalyzedTrace {
  const events = [
    ev('sor-1', 0, 'front', null, -40, null),
    ev('sor-2', launchM, 'launch', 0.3, -40, att),
    ev('sor-3', launchM + 600, 'reflective', 0.4, reflMid, att),
    ev('sor-4', launchM + 1200, 'reflective', 0.35, -38, att),
    ev('sor-5', launchM + 1300, 'end', null, -14, att),
  ];
  return {
    id: 'mm', fileName: 'mm.sor', sha256: '', warnings: [], sorEvents: events, engineEvents: [], events, endM: launchM + 1300, totalLossDb: null, noiseFloorDb: -40,
    launch: { detected: true, xM: launchM, note: '' },
    meta: { wavelengthNm: lambda, pulseNs: 10, ior: 1.482, bscDb: -68, rangeM: 5000, spacingM: 0.25, n: 20000, averages: 1, averagingTimeS: 30, dateIso: '', cableId: '', fiberId: '', locationA: '', locationB: '', operator: '', comment: '', supplier: '', mainframe: '', softwareRev: '' },
  };
}

test('grade multimode at 850 / 1300 nm: attenuation per profile, multimode reflectance, ISO launch cord minimum', () => {
  assert.equal(modeForWavelength(850), 'multimode');
  assert.equal(modeForWavelength(1300), 'multimode');
  assert.equal(modeForWavelength(1310), 'singlemode');
  const t = mmTrace(850, 3.2, 100);
  const sp = defineSpan(t, { receiveStart: 'sor-4' });
  assert.equal(sp.loss.levelDb, null, 'no samples: sum only');
  const expSum = 0.3 + 0.4 + 0.35 + (3.2 * 1200) / 1000;
  assert.ok(Math.abs(sp.loss.sumDb! - expSum) < 1e-9, `sum ${sp.loss.sumDb} vs ${expSum}`);
  const tia = grade(t, sp, ISP, 850, { minSectionM: 100 });
  assert.equal(tia.fiberMode, 'multimode');
  assert.equal(tia.connectorKind, 'multimode');
  assert.ok(byName(tia, 'section attenuation').every((c) => c.pass === false && c.limit === 3.0), 'TIA: 3.2 > 3.0 dB/km at 850 nm');
  const iso = grade(t, sp, ISO_OS2, 850, { minSectionM: 100 });
  assert.ok(byName(iso, 'section attenuation').every((c) => c.pass === true && c.limit === 3.5), 'ISO OM3 / OM4: 3.2 <= 3.5 dB/km');
  assert.ok(byName(iso, 'reflectance').every((c) => c.pass === true && c.limit === -20), '-30 / -38 / -40 dB under the multimode -20 dB');
  assert.equal(byName(iso, 'launch cord length')[0].pass, true, '100 m >= 75 m multimode');
  assert.equal(byName(iso, 'receive cord length')[0].pass, true);
  // short launch, reflective connector over -20 dB, 1300 nm
  const t2 = mmTrace(1300, 1.2, 50, -18);
  const sp2 = defineSpan(t2, { receiveStart: 'sor-4' });
  const iso2 = grade(t2, sp2, ISO_OS2, 1300, { minSectionM: 100 });
  assert.equal(byName(iso2, 'launch cord length')[0].pass, false, '50 m < 75 m');
  assert.equal(evCheck(iso2, 'sor-3', 'reflectance')!.pass, false, '-18 dB above -20 dB');
  assert.ok(byName(iso2, 'section attenuation').every((c) => c.pass === true && c.limit === 1.5));
  // 1300 nm multimode never picks up a single-mode 1310 nm limit
  assert.equal(attenuationLimit(OSP, 1300)!.nm, 1300);
  assert.equal(attenuationLimit(OSP, 1310)!.nm, 1310);
  assert.equal(attenuationLimit(OSP, 1300, 'singlemode')!.nm, 1310);
  // reference-grade cords: multimode end connections at 0.50 dB (ISO) instead of 0.75
  const ref = grade(t2, sp2, ISO_OS2, 1300, { minSectionM: 100, referenceGradeCords: true });
  assert.equal(ref.events.find((e) => e.eventId === 'sor-2')!.gradedAs, 'reference-connector');
  assert.equal(evCheck(ref, 'sor-2', 'reference-grade end connection loss')!.limit, 0.5);
  noEm([tia, iso, iso2, ref]);
});

// ───────────────────────────── profiles

test('named profiles: every limit is cited (a CITATIONS key with a URL) or marked default with a reason', () => {
  const ids = listProfiles().map((p) => p.id);
  for (const id of ['tia-568.3-e-osp', 'tia-568.3-e-isp', 'tia-568.3-e-indoor-outdoor', 'iso-iec-14763-3-os2', 'iso-iec-14763-3-os1a']) assert.ok(ids.includes(id), id);
  assert.equal(resolveProfile().id, DEFAULT_PROFILE_ID);
  for (const c of Object.values(CITATIONS)) assert.ok(/^https:\/\//.test(c.url) && c.title.length > 10 && c.says.length > 20, c.key);
  const limits = (p: Profile): Limit[] => {
    const out: Limit[] = [...Object.values(p.attenuationDbPerKm), p.eventLossMaxDb.connector, p.eventLossMaxDb.splice, p.reflectanceMaxDb.upc, p.reflectanceMaxDb.apc, p.reflectanceMaxDb.multimode];
    for (const x of [p.eventLossMaxDb.mechanicalSplice, p.eventLossMaxDb.splitter, p.reflectanceMaxDb.spliceSinglemode, p.reflectanceMaxDb.spliceMultimode, p.orlMinDb, p.budget?.connectorDb, p.budget?.spliceDb]) if (x) out.push(x);
    if (p.eventLossMaxDb.referenceGradeConnector) out.push(p.eventLossMaxDb.referenceGradeConnector.singlemode, p.eventLossMaxDb.referenceGradeConnector.multimode);
    if (p.launchCordMinM) out.push(p.launchCordMinM.singlemode, p.launchCordMinM.multimode);
    return out;
  };
  for (const p of Object.values(PROFILES)) {
    for (const k of ['850', '1300', '1310', '1550', '1625']) assert.ok(p.attenuationDbPerKm[k], `${p.id} has ${k} nm`);
    for (const l of limits(p)) {
      if (l.source === 'default') assert.ok(l.note && l.note.length > 20, `${p.id}: a default says why`);
      else for (const k of l.source.split(' + ')) assert.ok(CITATIONS[k], `${p.id}: source ${k} is cited`);
      assert.ok(!sourceText(l).includes(EM));
    }
    for (const k of p.sources) assert.ok(CITATIONS[k], `${p.id}: ${k}`);
    noEm(p);
  }
  // the looked-up values
  assert.deepEqual([OSP.attenuationDbPerKm['1310'].value, OSP.attenuationDbPerKm['1550'].value, OSP.attenuationDbPerKm['1625'].value], [0.4, 0.4, 0.4]);
  assert.deepEqual([ISP.attenuationDbPerKm['1310'].value, ISP.attenuationDbPerKm['850'].value, ISP.attenuationDbPerKm['1300'].value], [1.0, 3.0, 1.5]);
  assert.equal(PROFILES['tia-568.3-e-indoor-outdoor'].attenuationDbPerKm['1550'].value, 0.5);
  assert.deepEqual([OSP.eventLossMaxDb.connector.value, OSP.eventLossMaxDb.splice.value, OSP.reflectanceMaxDb.upc.value, OSP.reflectanceMaxDb.multimode.value], [0.75, 0.3, -35, -20]);
  assert.equal(OSP.reflectanceMaxDb.apc.source, 'default');
  assert.deepEqual([ISO_OS2.attenuationDbPerKm['850'].value, ISO_OS2.reflectanceMaxDb.apc.value, ISO_OS2.launchCordMinM!.singlemode.value, ISO_OS2.launchCordMinM!.multimode.value], [3.5, -60, 150, 75]);
  assert.equal(PROFILES['iso-iec-14763-3-os1a'].attenuationDbPerKm['1310'].value, 1.0);
});

test('custom profiles from a job: validated with zod, plain errors; extends a named profile; ORL minimum', () => {
  const bad = checkProfile({ eventLossMaxDb: { connector: -1, splice: 0.3 }, reflectanceMaxDb: { upc: 5 }, attenuationDbPerKm: { abc: 0.4 } });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /eventLossMaxDb\.connector/.test(e) && /0 to 40 dB/.test(e)), bad.errors.join(' | '));
  assert.ok(bad.errors.some((e) => /reflectanceMaxDb\.upc/.test(e) && /negative/.test(e)));
  assert.ok(bad.errors.some((e) => /attenuationDbPerKm\.abc/.test(e) && /keys are nm/.test(e)), bad.errors.join(' | '));
  assert.ok(checkProfile({ attenuationDbPerKm: { '9999': 0.4 } }).errors.some((e) => /600 to 1700 nm/.test(e)));
  assert.ok(checkProfile({ unknownKey: 1 }).errors.some((e) => /unknownKey|Unrecognized/i.test(e)));
  assert.ok(checkProfile({ extends: 'tia-9999' }).errors.some((e) => /not a named profile/.test(e)));
  const missing = checkProfile({ attenuationDbPerKm: { '1550': 0.3 } });
  assert.ok(missing.errors.some((e) => /eventLossMaxDb\.connector: required/.test(e)) && missing.errors.some((e) => /reflectanceMaxDb\.apc: required/.test(e)));
  assert.ok(checkProfile({ extends: 'tia-568.3-e-osp', reflectanceMaxDb: { upc: -50, apc: -40 } }).errors.some((e) => /APC connector reflects less/.test(e)));
  assert.throws(() => resolveProfile({ eventLossMaxDb: { connector: 'x' } }), (e: unknown) => e instanceof ProfileError && e.errors.length > 0);
  assert.throws(() => resolveProfile('nope'), ProfileError);

  const full1 = checkProfile({
    id: 'job-17', name: 'Job 17 PON', attenuationDbPerKm: { '1310': 0.35, '1550': { value: 0.25, source: 'spec sheet' } },
    eventLossMaxDb: { connector: 0.5, splice: 0.1, mechanicalSplice: 0.5 }, reflectanceMaxDb: { upc: -45, apc: -60, multimode: -25 }, orlMinDb: 32,
    budget: { connectorDb: 0.5, spliceDb: 0.1, marginDb: 1 },
  });
  assert.ok(full1.ok, full1.errors.join(' | '));
  assert.equal(full1.profile!.attenuationDbPerKm['1550'].source, 'spec sheet');
  assert.equal(full1.profile!.eventLossMaxDb.connector.source, 'job');
  const ext = resolveProfile({ extends: 'iso-iec-14763-3-os2', eventLossMaxDb: { connector: 0.5 } });
  assert.equal(ext.eventLossMaxDb.connector.value, 0.5);
  assert.equal(ext.eventLossMaxDb.splice.value, 0.3, 'the rest comes from the named profile');
  assert.equal(ext.launchCordMinM!.singlemode.value, 150);
  assert.ok(ext.id.startsWith('iso-iec-14763-3-os2'));

  const s = full(1550);
  const sp = defineSpan(s.t, { sor: s.sor, receiveStart: 'sor-5' });
  const g1 = grade(s.t, sp, full1.profile!, 1550, { orlDb: s.sor.eventSummary.orlDb });
  const orl = byName(g1, 'span ORL')[0];
  assert.ok(orl && orl.limit === 32 && typeof orl.value === 'number');
  assert.equal(orl.pass, orl.value! >= 32);
  const g2 = grade(s.t, sp, full1.profile!, 1550, { orlDb: 20 });
  assert.equal(byName(g2, 'span ORL')[0].pass, false);
  const g3 = grade(s.t, sp, full1.profile!, 1550);
  assert.equal(byName(g3, 'span ORL')[0].pass, null, 'no ORL given: not graded');
  assert.ok(Math.abs(g1.budget!.limitDb - ((sp.lengthM / 1000) * 0.25 + 3 * 0.5 + 1 * 0.1 + 1)) < 1e-9, 'budget with the margin');
});

test('no em dash in the span, profile and quality sources or the doc', () => {
  for (const f of ['../src/span/span.ts', '../src/span/grade.ts', '../src/span/profiles.ts', '../src/quality/quality.ts', '../docs/pass-fail.md', './span.test.ts', './quality.test.ts']) {
    assert.ok(!readFileSync(join(here, f), 'utf8').includes(EM), f);
  }
});

export type { Span };

test('profile names that are Object.prototype members are no profile: a ProfileError, never a TypeError (whole-branch audit, parse L2)', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.throws(() => resolveProfile(name), (e: unknown) => e instanceof ProfileError && /is not a named profile/.test((e as Error).message), name);
    const r = checkProfile({ extends: name });
    assert.equal(r.ok, false, name);
    assert.ok(r.errors.some((x) => /is not a named profile/.test(x)), `${name}: ${r.errors.join(' | ')}`);
  }
});
