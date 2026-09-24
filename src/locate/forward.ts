/**
 * Forward model: where on the OTDR display a point on the route shows up.
 * Owner: locate agent. The inverse of locate(); used by calibration and by the consistency tests.
 *
 * display = launch end display + optical path (FDP of the shooting end -> point) / IOR set on the unit.
 * The optical path integrates the true group index of every fiber section crossed (IFC, cable,
 * a different fiber type after a splice), so a unit left on the wrong IOR is modeled exactly.
 */
import type { PlantRoute } from '../contract.js';
import { buildCableModel, cableAtGround, fiberAtCable, oplFromA, oplFromB, type CableModel } from '../plant/model.js';

export interface ShotContext {
  iorUsed: number;
  lambdaNm: number;
  launchM?: number;                 // display meters of the launch cable end (0 = none)
  direction?: 'A' | 'B';
  helixFactorPct?: number;
  useMarks?: boolean;
}

/** Display meters of an A-referenced fiber position (m from the A FDP). */
export function displayForFiberA(m: CableModel, fiberA: number, ctx: Pick<ShotContext, 'iorUsed' | 'launchM' | 'direction'>): number {
  const launch = ctx.launchM && ctx.launchM > 0 ? ctx.launchM : 0;
  const opl = ctx.direction === 'B' ? oplFromB(m, m.totalFiberM - fiberA) : oplFromA(m, fiberA);
  return launch + opl / ctx.iorUsed;
}

export type RoutePoint =
  | { fiberM: number }                                   // A-referenced fiber meters from the A FDP
  | { cableFt: number }                                  // A-referenced sheath feet from the A entrance splice
  | { groundFt: number }                                 // ground feet from the A end (at a structure: its splice / patch / middle of storage)
  | { structureId: string; offsetFt?: number };          // offsetFt ground feet past the structure toward B (0 = its known point)

export function fiberOfPoint(m: CableModel, p: RoutePoint): number {
  if ('fiberM' in p) return p.fiberM;
  if ('cableFt' in p) return fiberAtCable(m, p.cableFt);
  if ('groundFt' in p) return fiberAtCable(m, cableAtGround(m, p.groundFt));
  const o = m.byId.get(p.structureId);
  if (!o) throw new Error(`No structure ${p.structureId} on route ${m.route.id}.`);
  const off = p.offsetFt ?? 0;
  if (off === 0) return fiberAtCable(m, o.pointCableFt);
  return fiberAtCable(m, cableAtGround(m, o.groundFt + off));
}

/** Expected display distance of a point on the route for a shot. */
export function expectedDisplayM(route: PlantRoute, p: RoutePoint, ctx: ShotContext): number {
  const m = buildCableModel(route, { helixPct: ctx.helixFactorPct, lambdaNm: ctx.lambdaNm, useMarks: ctx.useMarks });
  return displayForFiberA(m, fiberOfPoint(m, p), ctx);
}

/**
 * Display distance where the far end of the route (the other end's FDP) shows for this shot, or null
 * when the route cannot be modeled. Lets a fault pick tell a break from the normal end of the fiber.
 */
export function expectedEndM(route: PlantRoute, ctx: { iorUsed: number; lambdaNm: number; launchM?: number; direction?: 'A' | 'B'; helixFactorPct?: number }): number | null {
  try {
    const m = buildCableModel(route, { helixPct: ctx.helixFactorPct, lambdaNm: ctx.lambdaNm });
    return displayForFiberA(m, ctx.direction === 'B' ? 0 : m.totalFiberM, ctx);
  } catch {
    return null;
  }
}
