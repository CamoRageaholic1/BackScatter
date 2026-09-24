/**
 * locate(): OTDR display distance + as-built -> the span (or structure) and ground feet, with the
 * worked math, an uncertainty band per source, a search window and the expected jacket mark.
 * Owner: locate agent.
 *
 * The chain (every step is recorded in `corrections`):
 *   display distance
 *   - launch cable end (the FDP connector's position on the trace)
 *   x IOR set on the unit / true group index of the cable at this wavelength   (optical path / n;
 *     a multimode cable at 850 / 1300 nm uses its multimode group index; a wavelength of the other
 *     fiber class is warned first, see wavelengthFiberMismatch in src/plant/fiber.ts)
 *   (+ fiber-type sections: a different fiber after a splice has its own index; integrated exactly)
 *   = fiber meters from the shooting end's FDP
 *   - inside plant (IFC, fiber; the entrance coil is sheath and comes off after the helix)
 *   / (1 + helix factor) = sheath feet past the entrance splice
 *   - entrance coil = sheath feet leaving the hut
 *   walk the structures: aerial spans x (1 + sag), UG spans as-is (or the recorded span sheath),
 *   riser, slack, splice coils on each side of a case
 *   = the span and the ground offset, or the structure whose riser / slack / coil holds the point.
 * Shot from B: the same from the B-end FDP backward, then converted to A-referenced feet.
 */
import type { LocateInput, LocateResult, LocateStep, PlantRoute, TraceEvent } from '../contract.js';
import {
  buildCableModel, cableAtFiber, cableSectionAt, DEFAULT_HELIX_TOL_PCT, DEFAULT_MARK_TOL_PCT, DEFAULT_SAG_TOL_PCT, fiberAtCable, fiberFromOpl,
  giAtFiber, groundAtCable, reelAt, sheathBreakdown, walk, type CableModel, type ModelStructure, type WalkHit,
} from '../plant/model.js';
import { fiberClassOf, FT_M, fmt, MISMATCH_PREFIX, round } from '../plant/fiber.js';
import { calibrateHelixDetailed, type CalibrationDetail } from './calibrate.js';

type Where = LocateResult['where'];

const PART_WORDS: Record<string, string> = {
  riser: 'riser',
  slack: 'slack loop',
  'coil-in': 'splice coil (A side of the case)',
  'coil-out': 'splice coil (B side of the case)',
  'entrance-coil': 'entrance splice coil',
  'b-entrance-coil': 'B-end entrance coil',
};

function assertInput(input: LocateInput): void {
  const bad = (what: string) => {
    throw new Error(`locate: ${what}`);
  };
  if (!input || !input.route || !Array.isArray(input.route.structures) || input.route.structures.length < 2) bad('route with at least two structures is required');
  if (!Number.isFinite(input.displayM)) bad('displayM must be a finite number of meters');
  if (!(Number.isFinite(input.iorUsed) && input.iorUsed >= 1.3 && input.iorUsed <= 1.7)) bad(`iorUsed ${input.iorUsed} is not a fiber IOR (1.3 to 1.7)`);
  if (!(Number.isFinite(input.lambdaNm) && input.lambdaNm >= 600 && input.lambdaNm <= 1700)) bad(`lambdaNm ${input.lambdaNm} is not an OTDR wavelength (600 to 1700 nm)`);
  if (input.launchM !== undefined && !(Number.isFinite(input.launchM) && input.launchM >= 0)) bad('launchM must be 0 or more meters');
  if (input.helixFactorPct !== undefined && !(Number.isFinite(input.helixFactorPct) && input.helixFactorPct >= 0 && input.helixFactorPct <= 5)) bad('helixFactorPct must be 0 to 5 percent');
}

const r2 = (v: number) => round(v, 2);
const r1 = (v: number) => round(v, 1);

export function locate(input: LocateInput): LocateResult {
  assertInput(input);
  const route: PlantRoute = input.route;
  const dir: 'A' | 'B' = input.direction === 'B' ? 'B' : 'A';
  const lam = input.lambdaNm;
  const ior = input.iorUsed;
  const launchM = input.launchM && input.launchM > 0 ? input.launchM : 0;
  const warnings: string[] = [];
  const steps: LocateStep[] = [];
  const step = (s: string, value: number, unit: string, note: string) => steps.push({ step: s, value, unit, note });

  // ---- helix per cable: overrides > manual refs / auto calibration > as-built
  const overrideFirst = typeof input.helixFactorPct === 'number';
  const bySection = input.helixBySection && Object.keys(input.helixBySection).length ? input.helixBySection : undefined;
  const override = overrideFirst || !!bySection;
  const base = buildCableModel(route, { lambdaNm: lam, helixPct: input.helixFactorPct, helixByName: bySection, useMarks: input.useMarks });
  const multi = base.cables.length > 1;
  if (bySection) for (const name of Object.keys(bySection)) if (!base.cables.some((c) => c.name === name)) warnings.push(`helixBySection names cable "${name}", which is not on this route; ignored.`);
  if (overrideFirst && multi) warnings.push(`helixFactorPct ${input.helixFactorPct}% overrides the first cable (${base.cables[0].name}) only; use helixBySection for the others.`);
  let helixPcts = base.cables.map((c) => c.helixPct);
  const helixWhy: string[] = base.cables.map((c) => (c.helixSource === 'as-built cable spec' ? 'from the as-built cable spec' : 'override given with the request'));
  const mode = input.calibrate ?? (input.traceEvents && input.traceEvents.length ? 'auto' : 'off');
  let cal: CalibrationDetail | null = null;
  const calCtx = { iorUsed: ior, lambdaNm: lam, launchM, direction: dir, resolutionM: input.resolutionM, spacingM: input.spacingM, helixPcts, useMarks: input.useMarks };
  if (Array.isArray(mode)) {
    cal = calibrateHelixDetailed(route, [], { ...calCtx, refs: mode });
  } else if (mode === 'auto' && input.traceEvents && input.traceEvents.length) {
    if (override) {
      cal = { calibration: { used: false, helixFactorPct: helixPcts[0], matched: [], note: 'Helix override given with the request; automatic calibration skipped.' }, tolPct: null, tolPcts: helixPcts.map(() => null), helixPcts, tolM: 0 };
    } else {
      cal = calibrateHelixDetailed(route, input.traceEvents, { ...calCtx, excludeM: [input.displayM] });
    }
  }
  if (cal) {
    const usedK = (k: number) => (multi ? !!cal!.calibration.sections?.[k]?.used : cal!.calibration.used);
    cal.helixPcts.forEach((v, k) => {
      if (usedK(k)) helixWhy[k] = `calibrated on the trace (as-built says ${fmt(helixPcts[k], 2)}%)`;
    });
    helixPcts = [...cal.helixPcts];
  }
  const m = buildCableModel(route, { helixPcts, lambdaNm: lam, useMarks: input.useMarks });
  for (const w of m.warnings) warnings.push(w);
  if (input.useMarks && !m.markWarp) warnings.push('useMarks was asked for, but no reel has two recorded jacket marks to take footage from; used the spans.');
  const nC = m.nCable;
  const S = m.structures;
  const first = S[0];
  const last = S[S.length - 1];
  const refEnd = dir === 'A' ? route.aEnd : route.bEnd;
  const farEnd = dir === 'A' ? route.bEnd : route.aEnd;

  // ---- display -> fiber meters from the shooting end's FDP
  step('OTDR display distance', r2(input.displayM), 'm', `event position read off the trace, unit IOR ${ior} at ${lam} nm${dir === 'B' ? `, shot from the B end (${route.bEnd.name})` : ''}`);
  const d = input.displayM - launchM;
  if (launchM > 0) step('minus launch cable', r2(d), 'm', `${fmt(input.displayM, 2)} - ${fmt(launchM, 2)} m (launch cable end: the FDP connector on the trace)`);
  else {
    step('no launch cable', r2(d), 'm', 'no launch cable entered: measured from the OTDR port, so the test jumper (1 to 3 m) is included and the FDP sits in the front dead zone');
    warnings.push('No launch cable: the first meters are in the OTDR dead zone and the jumper length is in the number. Use a launch cable to measure anything near the FDP.');
  }
  const opl = d * ior;
  const fUniform = opl / nC;
  const ratio = ior / nC;
  // multimode cable: the display (file IOR) is corrected with the cable's multimode group index; say so
  const mmCable = fiberClassOf(route.cable.fiberType, route.cable.spec) === 'multimode';
  const cableWords = mmCable ? `the ${route.cable.fiberType} multimode group index` : 'the cable';
  const mismatchNote = m.warnings.some((w) => w.startsWith(MISMATCH_PREFIX)) ? `; ${lam} nm does not match the fiber type, see the warnings` : '';
  step('IOR correction', r2(fUniform), 'm fiber', Math.abs(ior - nC) < 1e-7
    ? `unit IOR ${ior} matches ${cableWords} (${fmt(nC, 4)} at ${lam} nm, ${m.nCableSource}): no change${mismatchNote}`
    : `unit IOR ${ior}, ${mmCable ? cableWords : 'cable'} ${fmt(nC, 4)} at ${lam} nm (${m.nCableSource}): x ${ior}/${fmt(nC, 4)} = x ${ratio.toFixed(6)}${mismatchNote}`);
  const fRef = fiberFromOpl(m, opl, dir);
  if (Math.abs(fRef - fUniform) >= 0.005) {
    const other = m.sections.filter((s) => Math.abs(s.n - nC) > 1e-7).map((s) => `${s.label} n ${fmt(s.n, 4)}`).join('; ');
    step('fiber-type sections', r2(fRef), 'm fiber', `sections with a different group index on the way (${other}): integrated section by section, ${fRef > fUniform ? '+' : ''}${fmt(fRef - fUniform, 2)} m`);
  }
  const fA = dir === 'A' ? fRef : m.totalFiberM - fRef;
  const fAc = Math.max(0, Math.min(m.totalFiberM, fA));
  const secP = cableSectionAt(m, cableAtFiber(m, fAc));   // the cable at the point
  const hP = secP.h;
  if (Math.abs(ior - nC) >= 0.0001) {
    const offFt = Math.abs(d - fRef) / FT_M / (1 + hP);
    warnings.push(`Unit IOR ${ior} differs from the cable group index ${fmt(nC, 4)} at ${lam} nm. Corrected here; read at face value the distance would be off by about ${fmt(offFt)} ft of sheath.`);
  }
  step(`fiber from the ${dir}-end FDP`, r2(fRef), 'm', `${fmt(fRef / FT_M, 1)} ft of fiber from the FDP at ${refEnd.name}`);

  const fdpTol = Math.max(1, (input.resolutionM ?? 0) / 2 + (input.spacingM ?? 0));
  const ifcRefM = dir === 'A' ? m.ifcM : m.bIfcM;
  const ifcRefFt = dir === 'A' ? m.ifcFt : m.bIfcFt;
  const coilRef = dir === 'A' ? m.entranceCoilFt : m.bEntranceCoilFt;
  const ospFiber = fRef - ifcRefM;
  if (ifcRefM > 0) step('minus inside plant (IFC)', r2(ospFiber), 'm fiber', `IFC ${fmt(ifcRefFt)} ft (${fmt(ifcRefM, 2)} m) between the FDP and the entrance splice at ${refEnd.name}`);
  const cLast = m.cables[m.cables.length - 1];
  // sheath: fiber / (1 + helix), cable section by cable section from the shooting end
  const cab = dir === 'A' ? cableAtFiber(m, fA) : ospFiber > 0 ? cableAtFiber(m, fA) : m.endCableFt - ospFiber / FT_M / (1 + cLast.h);
  const cabFromSplice = dir === 'A' ? cab : m.endCableFt - cab;   // sheath from the shooting end's entrance splice
  if (ospFiber > 0) {
    if (!multi) {
      const c = m.cables[0];
      step('divide by (1 + helix)', r1(cabFromSplice), 'ft sheath', `${fmt(ospFiber / FT_M, 1)} ft of fiber / ${fmt(1 + c.h, 5)} (helix ${fmt(c.helixPct, 2)}%, ${helixWhy[0]}; the fiber is ${fmt(c.helixPct, 2)}% longer than the sheath) = ${fmt(cabFromSplice, 1)} ft of sheath past the entrance splice`);
    } else {
      const trav = dir === 'A' ? m.cables.slice(0, secP.index + 1) : m.cables.slice(secP.index).reverse();
      const bits = trav.map((c) => {
        const L = c.toCableFt - c.fromCableFt;
        if (c.index !== secP.index) return `${c.name}: ${fmt(L, 1)} ft of sheath = ${fmt(L * (1 + c.h), 1)} ft of fiber (helix ${fmt(c.helixPct, 2)}%, ${helixWhy[c.index]})`;
        const into = dir === 'A' ? cab - c.fromCableFt : c.toCableFt - cab;
        const remFiberFt = (dir === 'A' ? fA - c.fromFiberM : c.toFiberM - fA) / FT_M;
        return `the remaining ${fmt(remFiberFt, 1)} ft of fiber / ${fmt(1 + c.h, 5)} (${c.name}, helix ${fmt(c.helixPct, 2)}%, ${helixWhy[c.index]}) = ${fmt(into, 1)} ft of ${c.name} sheath`;
      });
      step('divide by (1 + helix), per cable', r1(cabFromSplice), 'ft sheath', `${fmt(ospFiber / FT_M, 1)} ft of fiber past the entrance splice, each cable with its own helix: ${bits.join('; ')}; total ${fmt(cabFromSplice, 1)} ft of sheath past the entrance splice`);
    }
    if (coilRef > 0) step('minus entrance coil', r1(cabFromSplice - coilRef), 'ft sheath', `${fmt(coilRef)} ft of sheath coiled at the entrance splice in ${refEnd.name}${cabFromSplice < coilRef ? ': the point is inside that coil' : ''}`);
    if (dir === 'B') step('A-referenced sheath', r1(cab), 'ft sheath', `as-built sheath entrance splice to entrance splice ${fmt(m.endCableFt, 1)} ft - ${fmt(cabFromSplice, 1)} ft from the B end = ${fmt(cab, 1)} ft from the A-end entrance splice`);
  }

  // ---- where is it
  let hit: WalkHit;
  let kindOverride: 'before-fdp' | 'fdp' | 'past-far' | null = null;
  if (fRef < -fdpTol) kindOverride = 'before-fdp';
  else if (fRef <= Math.min(fdpTol, ifcRefM > 0 ? ifcRefM / 2 : fdpTol)) kindOverride = 'fdp';
  else if (fRef > m.totalFiberM + fdpTol) kindOverride = 'past-far';
  if (kindOverride === 'before-fdp' || kindOverride === 'fdp') {
    const o = dir === 'A' ? first : last;
    hit = { kind: dir === 'A' ? 'inside-a' : 'inside-b', structure: o, next: null, part: 'fdp', offsetFt: 0, groundFt: o.groundFt, intoPartFt: 0 };
  } else if (kindOverride === 'past-far') {
    const o = dir === 'A' ? last : first;
    hit = { kind: 'past-end', structure: o, next: null, part: null, offsetFt: 0, groundFt: o.groundFt, intoPartFt: 0 };
  } else {
    hit = walk(m, cab, Math.max(0, Math.min(m.totalFiberM, fA)));
  }

  // ---- uncertainty (sheath feet at the point, then to ground)
  const nLocal = giAtFiber(m, fAc).n;
  const perM = ior / nLocal / FT_M / (1 + hP);        // display m -> sheath ft at the point
  const src: Array<{ name: string; d: number }> = [];
  if (input.spacingM && input.spacingM > 0) src.push({ name: `sample spacing (+/-1 sample, ${fmt(input.spacingM, 3)} m)`, d: input.spacingM * perM });
  if (input.resolutionM && input.resolutionM > 0) src.push({ name: `pulse resolution (+/-W/2, W = ${fmt(input.resolutionM, 1)} m)`, d: (input.resolutionM / 2) * perM });
  if (!launchM) src.push({ name: 'test jumper, no launch cable (+/-2 m)', d: 2 * perM });
  // helix: each cable's tolerance over its own sheath between the shooting end and the point (independent, so RSS)
  const [hLo, hHi] = dir === 'A' ? [0, Math.max(0, cab)] : [Math.min(cab, m.endCableFt), m.endCableFt];
  for (const c of m.cables) {
    const L = Math.max(0, Math.min(hHi, c.toCableFt) - Math.max(hLo, c.fromCableFt));
    if (multi && L <= 0) continue;
    const calTol = cal?.tolPcts?.[c.index];
    const calUsed = multi ? !!cal?.calibration.sections?.[c.index]?.used : !!cal?.calibration.used;
    const tolK = calUsed && calTol != null ? calTol : c.helixTolPct ?? DEFAULT_HELIX_TOL_PCT;
    const nm = multi ? `helix factor of ${c.name} +/-${fmt(tolK, 2)}%${calUsed ? ' (after calibration)' : ''} over ${fmt(L)} ft of its sheath` : `helix factor +/-${fmt(tolK, 2)}%${calUsed ? ' (after calibration)' : ''} over ${fmt(L)} ft of sheath`;
    src.push({ name: nm, d: (L * tolK) / 100 / (1 + hP) });
  }
  const bd = dir === 'A' ? sheathBreakdown(m, 0, Math.max(0, cab)) : sheathBreakdown(m, Math.min(cab, m.endCableFt), m.endCableFt);
  const sagTol = route.cable.sagTolPct ?? DEFAULT_SAG_TOL_PCT;
  if (bd.aerialGroundFt > 0) src.push({ name: `sag allowance +/-${fmt(sagTol, 2)}% over ${fmt(bd.aerialGroundFt)} ft of aerial spans`, d: (bd.aerialGroundFt * sagTol) / 100 });
  const markTol = route.cable.markTolPct ?? DEFAULT_MARK_TOL_PCT;
  const reel = reelAt(m.reels, cab);
  let nearRef: { cableFt: number; mark: number; structureId: string } | null = null;
  if (reel && reel.refs.length) nearRef = [...reel.refs].sort((a, b) => Math.abs(a.cableFt - cab) - Math.abs(b.cableFt - cab))[0];
  if (m.markWarp && nearRef) src.push({ name: `jacket mark tolerance +/-${fmt(markTol, 1)}% over ${fmt(Math.abs(cab - nearRef.cableFt))} ft from the mark at ${nearRef.structureId}`, d: (Math.abs(cab - nearRef.cableFt) * markTol) / 100 });
  const dTot = Math.sqrt(src.reduce((s, x) => s + x.d * x.d, 0));
  const inPlant = hit.kind === 'span' || hit.kind === 'structure';
  const g = hit.kind === 'past-end' ? (dir === 'A' ? m.totalGroundFt : 0) : hit.groundFt;
  const gAt = (c: number) => groundAtCable(m, c);
  const sources = src.map((x) => ({ name: x.name, ft: r1(inPlant ? Math.max(Math.abs(gAt(cab + x.d) - g), Math.abs(g - gAt(cab - x.d))) : 0) }));
  const minus = inPlant ? r1(g - gAt(cab - dTot)) : 0;       // inside plant / past the end: no ground band
  const plus = inPlant ? r1(gAt(cab + dTot) - g) : 0;

  // ---- search window
  const lo = g - minus;
  const hi = g + plus;
  let fromIdx = 0;
  let toIdx = S.length - 1;
  for (let i = 0; i < S.length; i++) if (S[i].groundFt <= lo + 1e-6) fromIdx = i;
  for (let i = S.length - 1; i >= 0; i--) if (S[i].groundFt >= hi - 1e-6) toIdx = i;
  if (hit.kind === 'structure' || hit.kind === 'inside-a' || hit.kind === 'inside-b' || hit.kind === 'past-end') {
    fromIdx = Math.min(fromIdx, hit.structure.i);
    toIdx = Math.max(toIdx, hit.structure.i);
  }
  if (hit.kind === 'span' && hit.next) {
    fromIdx = Math.min(fromIdx, hit.structure.i);
    toIdx = Math.max(toIdx, hit.next.i);
  }
  if (fromIdx > toIdx) [fromIdx, toIdx] = [toIdx, fromIdx];
  const searchWindow = { fromStructure: S[fromIdx].id, toStructure: S[toIdx].id, fromGroundFt: r1(S[fromIdx].groundFt), toGroundFt: r1(S[toIdx].groundFt) };

  // ---- walk description, where, position
  let where: Where;
  const position: LocateResult['position'] = {};
  const setPos = (o: ModelStructure, n: ModelStructure | null, f: number) => {
    const a = o.s;
    const b = n ? n.s : null;
    if (typeof a.lat === 'number' && typeof a.lon === 'number') {
      if (b && typeof b.lat === 'number' && typeof b.lon === 'number') {
        position.lat = round(a.lat + (b.lat - a.lat) * f, 7);
        position.lon = round(a.lon + (b.lon - a.lon) * f, 7);
      } else if (!b) {
        position.lat = a.lat;
        position.lon = a.lon;
      }
    }
    if (typeof a.x === 'number' && typeof a.y === 'number') {
      if (b && typeof b.x === 'number' && typeof b.y === 'number') {
        position.x = round(a.x + (b.x - a.x) * f, 2);
        position.y = round(a.y + (b.y - a.y) * f, 2);
      } else if (!b) {
        position.x = a.x;
        position.y = a.y;
      }
    }
  };

  const out0 = first.cableOutFt;
  if (hit.kind === 'span' && hit.next) {
    const o = hit.structure;
    const n = hit.next;
    const spanCab = n.cableInFt - o.cableOutFt;
    if (dir === 'A') {
      const b = sheathBreakdown(m, out0, o.cableOutFt);
      step(`walk the as-built to ${o.id}`, r1(cab - o.cableOutFt), 'ft sheath', `${fmt(o.cableOutFt - out0, 1)} ft of sheath from ${first.id} to ${o.id}: ${walkWords(b, m, out0, o.cableOutFt)}; ${fmt(cab - o.cableOutFt, 1)} ft of sheath left, into the span ${o.id} to ${n.id}`);
    } else {
      const b = sheathBreakdown(m, n.cableInFt, last.cableOutFt);
      step(`walk back from ${last.id} to ${n.id}`, r1(n.cableInFt - cab), 'ft sheath', `${fmt(last.cableOutFt - n.cableInFt, 1)} ft of sheath from ${last.id} back to ${n.id}: ${walkWords(b, m, n.cableInFt, last.cableOutFt)}; ${fmt(n.cableInFt - cab, 1)} ft of sheath left, into the span ${n.id} back toward ${o.id}`);
    }
    const type = n.spanType === 'aerial' ? `aerial span, sheath / (1 + ${fmt(m.sagPct, 3)}% sag)` : 'UG span, sheath = ground';
    const recorded = typeof n.s.spanCableFt === 'number' ? ' (recorded span sheath)' : '';
    if (dir === 'A') step('sheath to ground in the span', r1(hit.offsetFt), 'ft ground', `${fmt(cab - o.cableOutFt, 1)} ft of sheath x ${fmt(n.spanFt, 1)}/${fmt(spanCab, 1)}${recorded} (${type}) = ${fmt(hit.offsetFt, 1)} ft past ${o.id}`);
    else step('sheath to ground in the span', r1(n.spanFt - hit.offsetFt), 'ft ground', `${fmt(n.cableInFt - cab, 1)} ft of sheath x ${fmt(n.spanFt, 1)}/${fmt(spanCab, 1)}${recorded} (${type}) = ${fmt(n.spanFt - hit.offsetFt, 1)} ft short of ${n.id}, i.e. ${fmt(hit.offsetFt, 1)} ft past ${o.id}`);
    step('ground feet from the A end', r1(g), 'ft ground', `${o.id} is ${fmt(o.groundFt)} ft from ${route.aEnd.name} + ${fmt(hit.offsetFt, 1)} ft`);
    where = { kind: 'span', spanFrom: o.id, spanTo: n.id, offsetFt: r1(hit.offsetFt) };
    if (multi) where.cable = secP.name;
    setPos(o, n, n.spanFt > 0 ? hit.offsetFt / n.spanFt : 0);
  } else if (hit.kind === 'structure') {
    const o = hit.structure;
    if (dir === 'A') {
      const b = sheathBreakdown(m, out0, o.cableInFt);
      step(`walk the as-built to ${o.id}`, r1(cab - o.cableInFt), 'ft sheath', `${fmt(o.cableInFt - out0, 1)} ft of sheath from ${first.id} to where the cable arrives at ${o.id}: ${walkWords(b, m, out0, o.cableInFt)}; the rest, ${fmt(cab - o.cableInFt, 1)} ft, is inside ${o.id}`);
    } else {
      const b = sheathBreakdown(m, o.cableOutFt, last.cableOutFt);
      step(`walk back from ${last.id} to ${o.id}`, r1(o.cableOutFt - cab), 'ft sheath', `${fmt(last.cableOutFt - o.cableOutFt, 1)} ft of sheath from ${last.id} back to where the cable leaves ${o.id}: ${walkWords(b, m, o.cableOutFt, last.cableOutFt)}; the rest, ${fmt(o.cableOutFt - cab, 1)} ft, is inside ${o.id}`);
    }
    let part: Where['part'] = (hit.part as Where['part']) ?? undefined;
    if (o.spliceCableFt !== null && Math.abs(cab - o.spliceCableFt) <= 1) part = 'splice';
    else if (o.s.patch && Math.abs(cab - o.pointCableFt) <= 1) part = 'patch';
    const pw = hit.part ? PART_WORDS[hit.part] ?? hit.part : 'stored cable';
    const partLen = o.parts.find((p) => p.part === hit.part);
    const inside = part === 'splice' ? `at the splice point of ${o.s.splice?.id} (${fmt(cab - o.cableInFt, 1)} ft of stored sheath in)`
      : part === 'patch' ? `at the patch point (${fmt(cab - o.cableInFt, 1)} ft of stored sheath in)`
        : `${fmt(hit.intoPartFt, 1)} ft into the ${partLen ? fmt(partLen.to - partLen.from) + ' ft ' : ''}${pw}${(hit.part === 'coil-in' || hit.part === 'coil-out') ? ` (${coilConvention(o)})` : ''}`;
    step(`inside ${o.id}`, r1(cab - o.cableInFt), 'ft sheath', `${inside}; ${o.id} is ${fmt(o.groundFt)} ft from ${route.aEnd.name}`);
    where = { kind: 'structure', spanFrom: o.id, spanTo: null, offsetFt: 0, structure: o.id, inStorageAt: o.id };
    if (multi) where.cable = secP.name;
    if (part) where.part = part;
    setPos(o, null, 0);
  } else if (hit.kind === 'past-end') {
    const o = hit.structure;
    const excessFiber = fRef - m.totalFiberM;
    const excessSheath = excessFiber / FT_M / (1 + (dir === 'A' ? cLast.h : m.cables[0].h));
    step('past the far end', r1(excessSheath), 'ft sheath', `${fmt(excessFiber, 1)} m of fiber (${fmt(excessSheath)} ft of sheath) beyond the FDP at ${farEnd.name}: the route as built is ${fmt(m.totalFiberM, 1)} m of fiber FDP to FDP`);
    where = { kind: 'past-end', spanFrom: o.id, spanTo: null, offsetFt: r1(excessSheath), structure: o.id };
    warnings.push(`The event is ${fmt(excessSheath)} ft of sheath past the ${farEnd.name} FDP, so it is not on this route as built. Check, in order: is this the right route; is there fiber past ${farEnd.name} (a splitter leg, a drop, a jumper to another cable); is the as-built short (unrecorded slack or a longer path); is the IOR or helix off; or is it a ghost (a strong reflection at half this distance).`);
    setPos(o, null, 0);
  } else {
    // inside plant at either end, or before the FDP
    const o = hit.structure;
    const endName = o.i === 0 ? route.aEnd.name : route.bEnd.name;
    let part: Where['part'];
    let what: string;
    if (kindOverride === 'before-fdp') {
      part = 'launch';
      what = `${fmt(-fRef, 1)} m before the FDP: in the launch cable, the test jumper or the OTDR port, not in the plant`;
      warnings.push(`The event is ${fmt(-fRef, 1)} m before the FDP at ${refEnd.name} (in the launch cable or at the OTDR connector). Check the launch cable and the port; it is not in the plant.`);
    } else if (kindOverride === 'fdp' || hit.part === 'fdp') {
      part = 'fdp';
      what = `at the FDP connector (${fmt(fRef, 2)} m from the launch cable end, within +/-${fmt(fdpTol, 1)} m)`;
      warnings.push(`The event is at the FDP in ${endName}. Clean and scope the FDP port and the jumper, and check the connection, before rolling a truck.`);
    } else if (hit.part === 'ifc') {
      part = 'ifc';
      const fromThatFdp = o.i === 0 ? fA : m.totalFiberM - fA;   // meters from the FDP at that end
      what = `${fmt(Math.max(0, fromThatFdp), 1)} m of fiber from its FDP: inside the IFC between the FDP and the entrance splice (${fmt(o.i === 0 ? m.ifcM : m.bIfcM, 1)} m)`;
      warnings.push(`The event is in the inside plant at ${endName} (the IFC between the FDP and the entrance splice). Check the FDP, the IFC route through the building and the entrance splice before rolling a truck.`);
    } else {
      part = 'entrance-coil';
      what = `${fmt(hit.intoPartFt, 1)} ft into the ${fmt(o.i === 0 ? m.entranceCoilFt : m.bEntranceCoilFt)} ft entrance splice coil`;
      warnings.push(`The event is in the entrance splice coil at ${endName} (inside the building or cable vault). Check the entrance splice case and the coil before rolling a truck.`);
    }
    step('inside plant', r2(fRef), 'm fiber', `${what} at ${endName}`);
    where = { kind: 'inside-plant', spanFrom: o.id, spanTo: null, offsetFt: 0, structure: o.id };
    if (part) where.part = part;
    if (part === 'entrance-coil') where.inStorageAt = o.id;
    setPos(o, null, 0);
  }

  // ---- known element within the band
  const bandFiber = Math.max(1, dTot * FT_M * (1 + hP) + 0.5);
  const knowns: Array<{ structureId: string; kind: 'fdp' | 'entrance-splice' | 'splice' | 'patch' | 'far-end'; label: string; f: number }> = [];
  knowns.push({ structureId: first.id, kind: dir === 'A' ? 'fdp' : 'far-end', label: `FDP at ${route.aEnd.name}`, f: 0 });
  if (m.ifcM > 0) knowns.push({ structureId: first.id, kind: 'entrance-splice', label: `entrance splice at ${route.aEnd.name}`, f: m.ifcM });
  for (const o of S) {
    if (o.i > 0 && o.s.splice && o.spliceCableFt !== null) knowns.push({ structureId: o.id, kind: 'splice', label: `splice case ${o.s.splice.id} at ${o.id}`, f: fiberAtCable(m, o.spliceCableFt) });
    if (o.s.patch) knowns.push({ structureId: o.id, kind: 'patch', label: `patch point at ${o.id}`, f: fiberAtCable(m, o.pointCableFt) });
  }
  if (m.bIfcM > 0) knowns.push({ structureId: last.id, kind: 'entrance-splice', label: `entrance splice at ${route.bEnd.name}`, f: fiberAtCable(m, m.endCableFt) });
  knowns.push({ structureId: last.id, kind: dir === 'A' ? 'far-end' : 'fdp', label: `FDP at ${route.bEnd.name}`, f: m.totalFiberM });
  let best: (typeof knowns)[number] | null = null;
  for (const k of knowns) if (Math.abs(k.f - fA) <= bandFiber && (!best || Math.abs(k.f - fA) < Math.abs(best.f - fA))) best = k;
  if (best && kindOverride !== 'before-fdp') {
    const deltaFt = r1((fA - best.f) / FT_M / (1 + hP));
    where.knownElement = { structureId: best.structureId, kind: best.kind, label: best.label, deltaFt };
    if (best.kind === 'splice' || best.kind === 'patch') warnings.push(`The event is within ${fmt(Math.abs(deltaFt), 1)} ft of the ${best.label}: if it is a loss at a splice or connector, open that ${best.kind === 'splice' ? 'case' : 'cabinet'} first.`);
    if (best.kind === 'far-end') warnings.push(`The event is at the far end of the route (${best.label}): the fiber is continuous that far.`);
  }

  // ---- expected jacket mark
  let nearestMark: LocateResult['nearestMark'];
  if (inPlant && reel) {
    if (nearRef && reel.dir !== null) {
      const expected = Math.round(nearRef.mark + reel.dir * (cab - nearRef.cableFt));
      const tolFt = Math.sqrt(dTot * dTot + ((Math.abs(cab - nearRef.cableFt) * markTol) / 100) ** 2);
      nearestMark = { structureId: nearRef.structureId, mark: nearRef.mark, deltaFt: r1(cab - nearRef.cableFt), expectedMarkAtFault: expected >= 0 ? expected : null, reel: reel.reel, markDir: reel.dir, toleranceFt: r1(tolFt) };
      step('expected jacket mark', expected, 'ft mark', `reel ${reel.reel} runs ${reel.dir > 0 ? 'ascending' : 'descending'}; mark ${nearRef.mark} at ${nearRef.structureId} ${reel.dir > 0 ? '+' : '-'} ${fmt(Math.abs(cab - nearRef.cableFt), 1)} ft ${cab >= nearRef.cableFt ? 'toward B' : 'back toward A'} = ${expected} (+/-${fmt(tolFt)} ft)`);
    } else if (nearRef) {
      nearestMark = { structureId: nearRef.structureId, mark: nearRef.mark, deltaFt: r1(cab - nearRef.cableFt), expectedMarkAtFault: null, reel: reel.reel };
    } else {
      // no mark on this reel: report the nearest recorded mark anywhere (different reel, so no expected mark)
      let any: { cableFt: number; mark: number; structureId: string; reel: string } | null = null;
      for (const r of m.reels) for (const ref of r.refs) if (!any || Math.abs(ref.cableFt - cab) < Math.abs(any.cableFt - cab)) any = { ...ref, reel: r.reel };
      if (any) nearestMark = { structureId: any.structureId, mark: any.mark, deltaFt: r1(cab - any.cableFt), expectedMarkAtFault: null, reel: any.reel };
    }
  }

  // ---- ghosts
  if (input.traceEvents && input.traceEvents.length) {
    const tolG = Math.max(2, (input.resolutionM ?? 0) / 2, 3 * (input.spacingM ?? 0));
    const self = input.traceEvents.find((e) => Math.abs(e.xM - input.displayM) <= tolG);
    if (self?.flags?.includes('possible-ghost')) warnings.push(`The trace analysis flags the event at ${fmt(self.xM, 1)} m as a possible ghost.`);
    const refl = input.traceEvents.filter((e) => (e.type === 'reflective' || e.type === 'launch' || e.type === 'front') && e.xM < input.displayM - tolG);
    const refls = [{ xM: 0 }, ...refl];
    const lossy = self && Math.abs(self.lossDb ?? 0) >= 0.1;
    if (!lossy) {
      outer: for (let j = 0; j < refls.length; j++) {
        for (let i = 0; i < j; i++) {
          const gx = 2 * refls[j].xM - refls[i].xM;
          if (Math.abs(gx - input.displayM) <= tolG && refls[j].xM > launchM + 1) {
            warnings.push(`Possible ghost: ${fmt(input.displayM, 1)} m is 2 x ${fmt(refls[j].xM, 1)} - ${fmt(refls[i].xM, 1)} m, an echo of the reflection at ${fmt(refls[j].xM, 1)} m, and the event shows no loss. Check that reflection first.`);
            break outer;
          }
        }
      }
    }
  }

  const unc = { minus, plus, sources, sheathFt: r1(dTot) };
  const result: LocateResult = {
    fiberM: r2(fRef),
    cableFt: r1(where.kind === 'inside-plant' ? (hit.structure.i === 0 ? 0 : m.endCableFt) : cab),
    groundFt: r1(g),
    where,
    position,
    uncertaintyFt: unc,
    searchWindow,
    corrections: steps,
    nearestMark,
    summary: '',
    warnings: dedupe(warnings),
    used: { direction: dir, lambdaNm: lam, iorUsed: ior, groupIndex: round(multi ? secP.n : nC, 6), helixFactorPct: round(hP * 100, 4), sagPct: secP.sagPct, launchM },
  };
  if (cal) {
    result.calibration = cal.calibration;
    if (multi) result.calibration = { ...cal.calibration, helixFactorPct: round(secP.helixPct, 4) };   // the located point's cable
  }
  result.summary = summaryLine(result, route, m);
  return result;
}

function coilConvention(o: ModelStructure): string {
  const sp = o.s.splice;
  if (!sp) return '';
  if (o.coilSource === 'total') return `${sp.id}: coilFtTotal ${fmt(o.coilFt * 2)} ft at the closure, split evenly: ${fmt(o.coilFt)} ft each side`;
  if (o.coilSource === 'each-side') return `${sp.id}: coilFtEachSide ${fmt(o.coilFt)} ft, ${fmt(o.coilFt * 2)} ft stored`;
  if (o.coilSource === 'coilFt (deprecated, each side)') return `${sp.id}: coilFt ${fmt(o.coilFt)} ft read as each side (deprecated field), ${fmt(o.coilFt * 2)} ft stored`;
  return `${sp.id}: no coil recorded`;
}

function walkWords(b: ReturnType<typeof sheathBreakdown>, m: CableModel, c1: number, c2: number): string {
  const parts = [`${fmt(b.groundFt)} ft of spans`];
  if (b.sagFt > 0.05) parts.push(`${fmt(b.sagFt, 1)} ft aerial sag`);
  if (b.slackFt > 0) parts.push(`${fmt(b.slackFt)} ft slack (${b.slackAt} loop${b.slackAt === 1 ? '' : 's'})`);
  if (b.riserFt > 0) parts.push(`${fmt(b.riserFt)} ft riser`);
  if (b.coilFt > 0) {
    const cases = m.structures.filter((o) => o.i > 0 && o.spliceCableFt !== null && o.spliceCableFt > Math.min(c1, c2) && o.spliceCableFt < Math.max(c1, c2));
    let how: string;
    if (cases.length && cases.length <= 3) how = cases.map(coilConvention).join('; ');
    else {
      const by = new Map<string, number>();
      for (const o of cases) by.set(o.coilSource, (by.get(o.coilSource) ?? 0) + 1);
      how = [...by.entries()].map(([k, v]) => `${k === 'total' ? 'recorded as total at the closure (split evenly)' : k === 'each-side' ? 'recorded each side' : k === 'none' ? 'none recorded' : 'coilFt read as each side (deprecated)'} at ${v}`).join(', ');
    }
    parts.push(`${fmt(b.coilFt)} ft splice coils (${b.spliceCases} case${b.spliceCases === 1 ? '' : 's'}: ${how})`);
  }
  return parts.join(' + ');
}

/** Unique warnings; a wavelength / fiber type mismatch goes first (it can make every other number wrong). */
function dedupe(a: string[]): string[] {
  const u = [...new Set(a)];
  return u.filter((w) => w.startsWith(MISMATCH_PREFIX)).concat(u.filter((w) => !w.startsWith(MISMATCH_PREFIX)));
}

function summaryLine(r: LocateResult, route: PlantRoute, m: CableModel): string {
  const w = r.where;
  const band = r.uncertaintyFt.minus || r.uncertaintyFt.plus ? ` (+/-${fmt(Math.max(r.uncertaintyFt.minus, r.uncertaintyFt.plus))} ft)` : '';
  const win = r.searchWindow.fromStructure !== r.searchWindow.toStructure ? ` Search ${r.searchWindow.fromStructure} to ${r.searchWindow.toStructure}.` : '';
  const mark = r.nearestMark?.expectedMarkAtFault != null ? ` Look for jacket mark ${r.nearestMark.expectedMarkAtFault} (reel ${r.nearestMark.reel}, +/-${fmt(r.nearestMark.toleranceFt ?? 0)} ft).` : '';
  const miles = r.groundFt >= 2640 ? `, ${fmt(r.groundFt / 5280, 2)} mi` : '';
  if (w.kind === 'span') {
    const n = m.byId.get(w.spanTo as string)!;
    return `The event is in the ${n.spanType === 'aerial' ? 'aerial' : 'UG'} span ${w.spanFrom} to ${w.spanTo}${w.cable ? ` (${w.cable})` : ''}, about ${fmt(w.offsetFt)} ft past ${w.spanFrom}${band}; ${fmt(r.groundFt)} ft from ${route.aEnd.name}${miles}.${win}${mark}`;
  }
  if (w.kind === 'structure') {
    const o = m.byId.get(w.structure as string)!;
    const p = o.parts.find((x) => x.part === w.part);
    const words = PART_WORDS[w.part as string] ?? w.part;
    const what = w.part === 'splice' ? `at splice case ${o.s.splice?.id}` : w.part === 'patch' ? 'at the patch point'
      : p ? `about ${fmt(r.cableFt - p.from)} ft into the ${fmt(p.to - p.from)} ft ${words}` : w.part ? `in the ${words}` : 'in the stored cable';
    return `The event is at ${o.id} (${o.kind}${w.cable ? `, ${w.cable}` : ''}), ${what}; ${fmt(r.groundFt)} ft from ${route.aEnd.name}${miles}.${win}${mark}`;
  }
  if (w.kind === 'past-end') return `The event is ${fmt(w.offsetFt)} ft of sheath past the end of this route as built (${w.spanFrom}). Confirm the route and the far end before dispatching.`;
  const endName = w.spanFrom === route.aEnd.id ? route.aEnd.name : route.bEnd.name;
  if (w.part === 'launch') return `The event is before the FDP at ${endName}: in the launch cable or the OTDR connection, not in the plant.`;
  if (w.part === 'fdp') return `The event is at the FDP connector at ${endName}. Clean, scope and reseat before rolling a truck.`;
  if (w.part === 'ifc') return `The event is in the inside plant at ${endName} (IFC between the FDP and the entrance splice).`;
  return `The event is in the entrance splice coil at ${endName}.`;
}

export type { TraceEvent };
