// (b) Every Backscatter scenario, every strand that sees the primary fault: simulate with BSEngine at
// the scenario's ideal settings (BSRoute.buildLink with the launch cable), take the TRUE fault display
// distance (BSRoute.displayAt) and the DETECTED event from BSEngine.analyze, run locate(), and check
// the answer with BSRoute.judge. Includes Gainer shot from the far end (direction B), the Downeast
// file left on IOR 1.4600 (corrected), and the Ghost of Moosehead echo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BSEngine, BSRoute, BS_SCENARIOS } from '../src/engine.js';
import { scenarioToRoute } from '../src/plant/providers/backscatter.js';
import { locate } from '../src/locate/locate.js';
import { pickFaultLikeATech, shootScenario, type Shot } from '../src/locate/bench.js';
import { displayForFiberA } from '../src/locate/forward.js';
import { buildCableModel } from '../src/plant/model.js';
import type { LocateResult, PlantRoute } from '../src/contract.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const get = (id: string) => BS_SCENARIOS.find((s) => s.id === id);

function pickOf(r: LocateResult): { span: [string, string] } | { structure: string } {
  return r.where.kind === 'span' ? { span: [r.where.spanFrom, r.where.spanTo as string] } : { structure: r.where.structure ?? r.where.spanFrom };
}

function locWords(r: LocateResult): string {
  const w = r.where;
  if (w.kind === 'span') return `${w.spanFrom} to ${w.spanTo} +${Math.round(w.offsetFt)} ft`;
  if (w.kind === 'structure') return `at ${w.structure}${w.part ? ` (${w.part})` : ''}`;
  if (w.kind === 'inside-plant') return `${w.part ?? 'inside'} at ${w.structure}`;
  return `past ${w.spanFrom}`;
}

function truthWords(t: any): string {
  if (t.atStructure) return `at ${t.spanFrom} (${t.type})`;
  if (t.inSlack) return `at ${t.spanFrom} (in slack)`;
  return `${t.spanFrom} to ${t.spanTo} +${Math.round(t.offsetFt)} ft`;
}

interface Row { scenario: string; dir: string; strand: string; lam: string; detM: string; located: string; truth: string; errFt: string; uncFt: string; hits: string }
const rows: Row[] = [];

/** withEvents = a detected event (launch end as detected on the trace, auto calibration); else a true display (true launch end). */
function locateShot(route: PlantRoute, shot: Shot, displayM: number, withEvents: boolean, iorClaim?: number): LocateResult {
  return locate({
    route, displayM, iorUsed: iorClaim ?? shot.ior, lambdaNm: shot.lambdaNm, launchM: withEvents ? shot.launchDisplayM : shot.launchComputedM, direction: shot.direction,
    resolutionM: shot.resolutionM, spacingM: shot.spacingM, ...(withEvents ? { traceEvents: shot.events, calibrate: 'auto' as const } : {}),
  });
}

/** The shot a tech takes on this strand at the scenario's ideal settings (falls back to 1625/1650 when every ideal wavelength is live). */
function bestShot(scn: any, route: PlantRoute, strand: number, dir: 'A' | 'B', over: Partial<{ ior: number; pulseNs: number; lambdas: number[] }> = {}) {
  const pulse = over.pulseNs ?? scn.ideal.refinePulseNs ?? scn.ideal.pulseNs;
  const ideal: number[] = over.lambdas ?? scn.ideal.lambdas;
  let chosen: { shot: Shot; pick: NonNullable<ReturnType<typeof pickFaultLikeATech>>; outOfBand: boolean } | null = null;
  for (const set of [ideal, [1625, 1650]]) {
    for (const lam of set) {
      const shot = shootScenario(scn, strand, { lambdaNm: lam, pulseNs: pulse, rangeM: scn.ideal.rangeM, avgSec: scn.ideal.avgSec, ior: over.ior ?? scn.ideal.ior, direction: dir });
      if (shot.live) continue;
      const pick = pickFaultLikeATech(route, shot);
      if (!pick) continue;
      const better = !chosen || (pick.rule === 'end-short' && chosen.pick.rule !== 'end-short') || (pick.rule === chosen.pick.rule && pick.rule !== 'end-short' && pick.excessDb > chosen.pick.excessDb);
      if (better) chosen = { shot, pick, outOfBand: set !== ideal };
      if (pick.rule === 'end-short') break;
    }
    if (chosen) break;
  }
  return chosen;
}

/** The jacket mark truly at the fault, from the Backscatter layout (for span and in-slack faults). */
function trueMarkAt(scn: any, t: any): number | null {
  const L = BSRoute.layout(scn);
  const o = L.structures.find((x: any) => x.id === t.spanFrom);
  const reelDir = (id: string) => ((scn.reels || []).find((r: any) => r.id === id)?.markDir === -1 ? -1 : 1);
  if (t.inSlack) return o.trueMarkIn + reelDir(o.reel) * (t.cableFt - o.cableInFt);
  return o.trueMarkOut + reelDir(o.reelOut) * (t.cableFt - o.cableOutFt);
}

for (const scn of BS_SCENARIOS) {
  test(`scenario ${scn.id}: every strand that sees the fault is found in the right place`, () => {
    const route = scenarioToRoute(scn);
    const t = BSRoute.faultTruth(scn).find((f: any) => f.primary);
    assert.ok(t, 'scenario has a primary fault');
    const dirs: Array<'A' | 'B'> = scn.id === 'gainer' ? ['B'] : ['A'];
    let nT = 0;
    let nD = 0;
    let total = 0;
    let maxErr = 0;
    const misses: string[] = [];
    let idealRow: Row | null = null;
    for (const strand of t.strands as number[]) {
      for (const dir of dirs) {
        const c = bestShot(scn, route, strand, dir);
        if (!c) {
          misses.push(`strand ${strand}: no usable shot`);
          continue;
        }
        total++;
        const { shot, pick } = c;
        const truthD = BSRoute.displayAt(scn, t.fiberM, { lambda: shot.lambdaNm, launchM: shot.launchPhysM, ior: shot.ior, fromFarEnd: dir === 'B', strand });
        const rT = locateShot(route, shot, truthD, false);
        const rD = locateShot(route, shot, pick.event.xM, true);
        const jT = BSRoute.judge(scn, pickOf(rT));
        const jD = BSRoute.judge(scn, pickOf(rD));
        if (jT.hit) nT++;
        else misses.push(`strand ${strand} ${dir} truth display ${truthD.toFixed(1)} m -> ${locWords(rT)}: ${jT.verdict}`);
        if (jD.hit) nD++;
        else misses.push(`strand ${strand} ${dir} detected ${pick.event.xM.toFixed(1)} m (${pick.why}) -> ${locWords(rD)}: ${jD.verdict}`);
        const err = Math.abs(rD.groundFt - t.groundFt);
        maxErr = Math.max(maxErr, err);
        // expected jacket mark at the true point matches the jacket (span and slack faults)
        if (!t.atStructure && rT.nearestMark?.expectedMarkAtFault != null) {
          const tm = trueMarkAt(scn, t);
          if (tm !== null) assert.ok(Math.abs(rT.nearestMark.expectedMarkAtFault - tm) <= 2, `${scn.id} strand ${strand}: expected mark ${rT.nearestMark.expectedMarkAtFault} vs jacket ${tm}`);
        }
        if (strand === scn.ideal.strand || (!idealRow && strand === (t.strands as number[])[0])) {
          idealRow = {
            scenario: scn.id, dir, strand: String(strand), lam: `${shot.lambdaNm}${c.outOfBand ? '*' : ''}`, detM: pick.event.xM.toFixed(1), located: locWords(rD), truth: truthWords(t),
            errFt: err.toFixed(0), uncFt: `-${rD.uncertaintyFt.minus}/+${rD.uncertaintyFt.plus}`, hits: '',
          };
        }
      }
      // Gainer: the truth display from the A end too (the event is only readable bidirectionally, but the math must hold both ways)
      if (scn.id === 'gainer') {
        const shotA = shootScenario(scn, strand, { lambdaNm: 1550, pulseNs: scn.ideal.pulseNs, rangeM: scn.ideal.rangeM, avgSec: scn.ideal.avgSec });
        const dA = BSRoute.displayAt(scn, t.fiberM, { lambda: 1550, launchM: shotA.launchPhysM, ior: shotA.ior });
        const rA = locateShot(route, shotA, dA, false);
        assert.ok(BSRoute.judge(scn, pickOf(rA)).hit, `gainer strand ${strand}: A-end truth display locates SC-A`);
      }
    }
    if (idealRow) {
      idealRow.hits = `${nT}/${total} truth, ${nD}/${total} detected`;
      rows.push(idealRow);
    }
    assert.equal(misses.length, 0, `${scn.id}: ${misses.slice(0, 5).join(' | ')}`);
    assert.ok(total > 0);
    assert.ok(maxErr < 250, `${scn.id}: worst detected error ${maxErr.toFixed(0)} ft`);
  });
}

test('gainer: bidirectional averaging picks SC-A; from A alone the gainer hides it', () => {
  // Bidirectional analysis the way the software does it: every event seen from either end is mapped to
  // one fiber position with the as-built, the splice loss is measured there on BOTH traces, and the two
  // readings are averaged (the backscatter step between reels cancels, the real loss stays).
  const scn = get('gainer');
  const route = scenarioToRoute(scn);
  let oneWayMisses = 0;
  for (const strand of [5, 6, 7, 8]) {
    // strands 5 and 6 are lit PON feeders: live at 1550, so shoot them out of band at 1625
    let lam = 1550;
    let A = shootScenario(scn, strand, { lambdaNm: lam, pulseNs: 30, rangeM: 20000, avgSec: 60 });
    if (A.live) A = shootScenario(scn, strand, { lambdaNm: (lam = 1625), pulseNs: 30, rangeM: 20000, avgSec: 60 });
    const B = shootScenario(scn, strand, { lambdaNm: lam, pulseNs: 30, rangeM: 20000, avgSec: 60, direction: 'B' });
    assert.ok(!A.live && !B.live, `strand ${strand}: not live at ${lam}`);
    const m = buildCableModel(route, { lambdaNm: lam });
    const fiberA = (shot: Shot, x: number) => {
      const r = locateShot(route, shot, x, true);
      return shot.direction === 'A' ? r.fiberM : m.totalFiberM - r.fiberM;
    };
    const cands = [...A.events.map((e) => ({ e, f: fiberA(A, e.xM) })), ...B.events.map((e) => ({ e, f: fiberA(B, e.xM) }))]
      .filter((c) => (c.e.type === 'nonreflective' || c.e.type === 'gain') && c.f > m.ifcM + 20 && c.f < m.totalFiberM - 20);
    let best: { avg: number; f: number } | null = null;
    for (const c of cands) {
      const xa = displayForFiberA(m, c.f, { iorUsed: A.ior, launchM: A.launchDisplayM });
      const xb = displayForFiberA(m, c.f, { iorUsed: B.ior, launchM: B.launchDisplayM, direction: 'B' });
      const la = BSEngine.measure.spliceLoss(A.result, xa, { leftM: 300, rightM: 300, gapM: 15 });
      const lb = BSEngine.measure.spliceLoss(B.result, xb, { leftM: 300, rightM: 300, gapM: 15 });
      const avg = (la + lb) / 2;
      if (!best || avg > best.avg) best = { avg, f: c.f };
    }
    assert.ok(best, `strand ${strand}: candidates from both directions`);
    const r = locate({ route, displayM: displayForFiberA(m, best.f, { iorUsed: A.ior, launchM: A.launchDisplayM }), iorUsed: A.ior, lambdaNm: lam, launchM: A.launchDisplayM, resolutionM: A.resolutionM, spacingM: A.spacingM });
    assert.ok(BSRoute.judge(scn, pickOf(r)).hit, `strand ${strand}: bidirectional pick ${locWords(r)} (${best.avg.toFixed(2)} dB)`);
    assert.equal(r.where.knownElement?.structureId, 'P-44');
    const oneWay = pickFaultLikeATech(route, A);
    if (oneWay && !BSRoute.judge(scn, pickOf(locateShot(route, A, oneWay.event.xM, true))).hit) oneWayMisses++;
  }
  assert.ok(oneWayMisses >= 1, 'from A alone, the gainer at SC-A sends at least one strand to the wrong case');
});

test('downeast: the file left on IOR 1.4600 is corrected (every strand), and would miss uncorrected', () => {
  const scn = get('downeast-long-haul');
  const route = scenarioToRoute(scn);
  const t = BSRoute.faultTruth(scn)[0];
  const wrong = scn.startSettings.ior as number;
  let hits = 0;
  let row: Row | null = null;
  for (const strand of t.strands as number[]) {
    const c = bestShot(scn, route, strand, 'A', { ior: wrong, lambdas: [1550] });
    assert.ok(c && c.pick.rule === 'end-short', `strand ${strand}: break seen at IOR ${wrong}`);
    const r = locateShot(route, c.shot, c.pick.event.xM, true);
    assert.ok(r.warnings.some((w) => /differs from the cable group index/.test(w)), 'IOR mismatch is called out');
    const truthD = BSRoute.displayAt(scn, t.fiberM, { lambda: 1550, launchM: c.shot.launchPhysM, ior: wrong });
    const rT = locateShot(route, c.shot, truthD, false);
    if (BSRoute.judge(scn, pickOf(r)).hit && BSRoute.judge(scn, pickOf(rT)).hit) hits++;
    if (strand === scn.ideal.strand) {
      const naive = locateShot(route, c.shot, c.pick.event.xM, false, 1.4681);
      assert.ok(!BSRoute.judge(scn, pickOf(naive)).hit, 'taking 1.4600 at face value misses');
      assert.ok(Math.abs(naive.groundFt - t.groundFt) > 1000, `uncorrected error ${Math.abs(naive.groundFt - t.groundFt).toFixed(0)} ft`);
      row = { scenario: 'downeast IOR 1.46', dir: 'A', strand: String(strand), lam: '1550', detM: c.pick.event.xM.toFixed(1), located: locWords(r), truth: truthWords(t), errFt: Math.abs(r.groundFt - t.groundFt).toFixed(0), uncFt: `-${r.uncertaintyFt.minus}/+${r.uncertaintyFt.plus}`, hits: '' };
    }
  }
  if (row) {
    row.hits = `${hits}/${t.strands.length} both`;
    rows.push(row);
  }
  assert.equal(hits, t.strands.length);
});

test('ghost of Moosehead: the echo at twice the cabinet is flagged and would send the crew to the wrong place', () => {
  const scn = get('ghost-of-moosehead');
  const route = scenarioToRoute(scn);
  const shot = shootScenario(scn, 7, { lambdaNm: 1650, pulseNs: 100, rangeM: 20000, avgSec: 60 });
  const cab = shot.events.filter((e) => e.type === 'reflective').sort((a, b) => (b.lossDb ?? 0) - (a.lossDb ?? 0))[0];
  const ghost = shot.events.find((e) => e.type === 'reflective' && Math.abs(e.xM - 2 * cab.xM) < 5);
  assert.ok(ghost, 'engine shows the echo at 2x the cabinet');
  const r = locateShot(route, shot, ghost.xM, true);
  assert.ok(r.warnings.some((w) => /Possible ghost/.test(w)), r.warnings.join(' | '));
  assert.ok(!BSRoute.judge(scn, pickOf(r)).hit, 'the ghost location is wrong, which is why it is flagged');
  const real = locateShot(route, shot, cab.xM, true);
  assert.ok(BSRoute.judge(scn, pickOf(real)).hit);
  assert.equal(real.where.structure, 'FDH-GJ');
});

test('scenario table', () => {
  const H: Row = { scenario: 'scenario', dir: 'dir', strand: 'strand', lam: 'nm', detM: 'detected m', located: 'located', truth: 'truth', errFt: 'err ft', uncFt: 'band ft', hits: 'all strands' };
  const all = [H, ...rows];
  const keys = Object.keys(H) as Array<keyof Row>;
  const w = keys.map((k) => Math.max(...all.map((r) => r[k].length)));
  const line = (r: Row) => keys.map((k, i) => r[k].padEnd(w[i])).join(' | ');
  console.log('\n' + [line(H), w.map((n) => '-'.repeat(n)).join('-|-'), ...rows.map(line)].join('\n') + '\n(* = lit strand shot out of band)\n');
  assert.ok(rows.length >= 9);
});
