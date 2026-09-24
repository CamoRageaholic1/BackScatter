/**
 * Locate bench: shoot a Backscatter scenario with the Backscatter engine and turn the result into
 * TraceEvents, so locate() can be checked end to end without a .sor file. Owner: locate agent.
 * Used by the locate tests; also handy for demos and evals (simulated shots on the training routes).
 *
 * pickFaultLikeATech() is the fault-pick rule the bench uses. It looks only at the trace and the
 * as-built, never at the scenario's answer:
 *   1. If the trace ends well short of the route's far end, and the end is a real end (not the trace
 *      fading into the noise floor), the fiber is broken: pick the end event.
 *   2. Otherwise pick the event with the largest loss not explained by the plant: its loss minus the
 *      allowance for a known element within the match window (splice case 0.10 dB, connector or patch
 *      point 0.50 dB, FDP 0.50 dB), ignoring the end, events inside the launch cable, and splitter-type
 *      events at the far end (where PON splitters are). A "splitter" anywhere else is a big loss with
 *      backscatter behind it, and the as-built has no splitter there: a candidate like any other.
 */
import type { PlantRoute, TraceEvent, TraceEventType } from '../contract.js';
import { BSEngine, BSRoute } from '../engine.js';
import { buildCableModel, fiberAtCable } from '../plant/model.js';
import { displayForFiberA } from './forward.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface ShotOptions {
  lambdaNm: number;
  pulseNs: number;
  rangeM: number;
  avgSec: number;
  ior?: number;                       // IOR set on the unit (default: the cable's true group index)
  direction?: 'A' | 'B';
  launchM?: number;                   // physical launch cable length (default: scenario.launchCableM)
  seed?: number;
}

export interface Shot {
  scenarioId: string;
  strand: number;
  direction: 'A' | 'B';
  lambdaNm: number;
  pulseNs: number;
  ior: number;
  launchPhysM: number;
  launchDisplayM: number;             // where the FDP shows on the trace (detected launch event, else computed)
  launchComputedM: number;            // where the FDP truly is on the display (BSRoute.displayAt of fiber 0)
  launchDetected: boolean;
  resolutionM: number;
  spacingM: number;
  live: boolean;
  endM: number;
  events: TraceEvent[];
  result: any;
  analysis: any;
}

export function toTraceEvents(an: any): TraceEvent[] {
  const out: TraceEvent[] = [];
  (an?.events ?? []).forEach((e: any, k: number) => {
    let type: TraceEventType;
    if (k === 0 || (e.flags ?? []).includes('front')) type = 'front';
    else if (['launch', 'reflective', 'nonreflective', 'gain', 'splitter', 'end'].includes(e.type)) type = e.type;
    else type = 'unknown';
    out.push({
      id: `eng-${e.i}`,
      source: 'engine',
      index: e.i,
      xM: e.x,
      type,
      lossDb: e.loss ?? null,
      reflDb: e.refl ?? null,
      saturated: !!e.saturated,
      attBeforeDbPerKm: typeof e.sectionAttBefore === 'number' ? e.sectionAttBefore : null,
      flags: [...(e.flags ?? [])],
    });
  });
  return out;
}

export function trueGroupIndex(scn: any, lambdaNm: number): number {
  return BSRoute.groupIndex(scn.cable?.fiberType || 'G652D', lambdaNm);
}

export function shootScenario(scn: any, strand: number, o: ShotOptions): Shot {
  const dir = o.direction === 'B' ? 'B' : 'A';
  const launchPhysM = o.launchM ?? scn.launchCableM ?? 0;
  const ior = o.ior ?? trueGroupIndex(scn, o.lambdaNm);
  const link = BSRoute.buildLink(scn, strand, { launchM: launchPhysM, fromFarEnd: dir === 'B' });
  const res = BSEngine.simulate(link, { lambda: o.lambdaNm, pulseNs: o.pulseNs, rangeM: o.rangeM, avgSec: o.avgSec, ior, seed: o.seed ?? 11 });
  const computedLaunch = launchPhysM > 0 ? BSRoute.displayAt(scn, 0, { lambda: o.lambdaNm, launchM: launchPhysM, ior }) : 0;
  const an = res.liveDetected ? { events: [], endX: 0 } : BSEngine.analyze(res, { launchM: computedLaunch });
  const events = toTraceEvents(an);
  const le = events.find((e) => e.type === 'launch');
  return {
    scenarioId: scn.id, strand, direction: dir, lambdaNm: o.lambdaNm, pulseNs: o.pulseNs, ior, launchPhysM,
    launchDisplayM: le ? le.xM : computedLaunch, launchComputedM: computedLaunch, launchDetected: !!le,
    resolutionM: res.pulseWidthM, spacingM: res.dx, live: !!res.liveDetected, endM: an.endX ?? 0, events, result: res, analysis: an,
  };
}

export interface BenchPick { event: TraceEvent; rule: 'end-short' | 'largest-excess-loss'; excessDb: number; why: string }

export function pickFaultLikeATech(route: PlantRoute, shot: Shot): BenchPick | null {
  if (shot.live || !shot.events.length) return null;
  const m = buildCableModel(route, { lambdaNm: shot.lambdaNm });
  const ctx = { iorUsed: shot.ior, launchM: shot.launchDisplayM, direction: shot.direction };
  const farEnd = displayForFiberA(m, shot.direction === 'A' ? m.totalFiberM : 0, ctx);
  const tol = Math.max(3, shot.resolutionM, 3 * shot.spacingM);
  const end = shot.events.find((e) => e.type === 'end');
  const inNoise = !!end && (end.flags.includes('in-noise') || end.flags.includes('near-noise'));
  if (end && !inNoise && end.xM < farEnd - Math.max(100, 3 * shot.resolutionM)) {
    return { event: end, rule: 'end-short', excessDb: 0, why: `trace ends at ${end.xM.toFixed(1)} m, ${(farEnd - end.xM).toFixed(0)} m short of the far end (${farEnd.toFixed(1)} m): broken fiber` };
  }
  const known: Array<{ x: number; allow: number; what: string }> = [{ x: shot.launchDisplayM, allow: 0.5, what: 'FDP' }];
  for (const o of m.structures) {
    if (o.i > 0 && o.s.splice && o.spliceCableFt !== null) known.push({ x: displayForFiberA(m, fiberAtCable(m, o.spliceCableFt), ctx), allow: 0.1, what: `splice ${o.s.splice.id}` });
    if (o.s.patch) known.push({ x: displayForFiberA(m, fiberAtCable(m, o.pointCableFt), ctx), allow: 0.5, what: `patch at ${o.id}` });
  }
  if (m.ifcM > 0) known.push({ x: displayForFiberA(m, m.ifcM, ctx), allow: 0.1, what: 'entrance splice (A)' });
  let best: BenchPick | null = null;
  for (const e of shot.events) {
    if (e.type === 'end' || e.type === 'front') continue;
    if (e.type === 'splitter' && Math.abs(e.xM - farEnd) <= Math.max(tol, 50)) continue;
    if (e.xM < shot.launchDisplayM - tol) continue;
    const k = known.filter((q) => Math.abs(q.x - e.xM) <= tol).sort((a, b) => Math.abs(a.x - e.xM) - Math.abs(b.x - e.xM))[0];
    const loss = e.lossDb ?? 0;
    const excess = loss - (k ? k.allow : 0);
    if (!best || excess > best.excessDb) best = { event: e, rule: 'largest-excess-loss', excessDb: excess, why: `largest loss not explained by the plant: ${loss.toFixed(2)} dB${k ? ` at the ${k.what} (allowance ${k.allow} dB)` : ''}` };
  }
  return best;
}
