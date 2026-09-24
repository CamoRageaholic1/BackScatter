/**
 * Helix-factor calibration against known-location events on the trace.
 * Owner: locate agent.
 *
 * Splice cases, cabinet patch points and the entrance splice are at known places on the as-built, so
 * they should show on the trace where the model says. If the as-built helix factor is wrong, every one
 * of them is off by an amount that grows with distance. calibrateHelix() matches trace events to those
 * known points, fits the helix factor that best explains their display positions (bounded 0 to 4%),
 * and accepts the fit only with at least one solid, helix-sensitive match and a real improvement in
 * the residual over the as-built value.
 *
 * Expected display is exactly affine in each cable's helix factor h (fiber = IFC + sum of sheath x
 * (1 + h) per cable, and the optical path is linear in the fiber section lengths), so each known point
 * k has, for the cable being fitted,
 *   expected_k(h) = a_k + b_k * h
 * and the least-squares fit over the matches is closed form: h = sum b (obs - a) / sum b^2.
 *
 * Multi-cable routes (a splice that hands the strand to another cable): each cable has its own helix.
 * The cables are fitted one at a time from the shooting end outward, each with the known points inside
 * it and the cables before it held at their (already fitted or as-built) values. A cable with no solid
 * match keeps its as-built helix.
 */
import type { EventRole, LocateResult, PlantRoute, TraceEvent, TraceEventType } from '../contract.js';
import { buildCableModel, fiberAtCable, type CableModel } from '../plant/model.js';
import { fmt, round } from '../plant/fiber.js';
import { displayForFiberA } from './forward.js';

export interface CalibrateCtx {
  iorUsed: number;
  lambdaNm: number;
  launchM?: number;
  direction?: 'A' | 'B';
  resolutionM?: number;
  spacingM?: number;
  nominalHelixPct?: number;                          // the first cable's starting helix (default route.cable.helixFactorPct)
  helixPcts?: Array<number | undefined>;             // starting helix per cable section (index), wins over nominalHelixPct
  helixByName?: Record<string, number>;              // starting helix per cable section, by cable name
  refs?: Array<{ displayM: number; structureId: string }>;  // manual: "this event is that structure"
  excludeM?: number[];                               // display positions not to use (the event being located)
  useMarks?: boolean;
  maxHelixPct?: number;                              // default 4
}

export type KnownKind = 'entrance-splice' | 'splice' | 'patch' | 'far-end' | 'fdp' | 'storage';

export interface KnownPoint {
  structureId: string;
  kind: KnownKind;
  label: string;
  cableFt: number | null;                            // A-referenced sheath (null for the FDP / IFC ends)
  a: number;                                         // expected display with the fitted cable's helix at 0
  b: number;                                         // d(display)/dh of that cable, meters per unit helix (0 = independent)
  sensitive: boolean;
  accepts: TraceEventType[];
}

export type Calibration = NonNullable<LocateResult['calibration']>;

export interface CalibrationDetail {
  calibration: Calibration;
  tolPct: number | null;                             // remaining helix uncertainty of the first cable after an accepted fit (percent points)
  tolPcts: Array<number | null>;                     // the same per cable section
  helixPcts: number[];                               // helix per cable section to use (fitted where accepted, else the starting value)
  tolM: number;                                      // match window used
}

const SPLICE_TYPES: TraceEventType[] = ['nonreflective', 'gain', 'unknown'];
/**
 * A labeled event (src/trace/labels.ts) matches only the known points its label names, whatever it measured
 * as: a non-reflective APC connector labeled "patch" can anchor a patch point; a bend or the fault never anchors.
 */
const ROLE_KINDS: Partial<Record<EventRole, KnownKind[]>> = {
  patch: ['patch', 'fdp'],
  splice: ['splice', 'entrance-splice'],
  launch: ['fdp'],
  end: ['far-end'],
};
function fits(k: { kind: KnownKind; accepts: TraceEventType[] }, ev: TraceEvent): boolean {
  if (ev.role) return !!ROLE_KINDS[ev.role]?.includes(k.kind);
  return k.accepts.includes(ev.type);
}
const PATCH_TYPES: TraceEventType[] = ['reflective', 'nonreflective', 'unknown'];
const H1 = 0.04;

/** A-referenced fiber position of a known point in a model. */
function fiberOf(m: CableModel, k: { kind: KnownKind; structureId: string }): number {
  const o = m.byId.get(k.structureId)!;
  switch (k.kind) {
    case 'fdp':
      return o.i === 0 ? 0 : m.totalFiberM;
    case 'entrance-splice':
      return o.i === 0 ? m.ifcM : fiberAtCable(m, m.endCableFt);
    case 'far-end':
      return o.i === 0 ? 0 : m.totalFiberM;
    case 'splice':
      return fiberAtCable(m, o.spliceCableFt ?? o.pointCableFt);
    default:
      return fiberAtCable(m, o.pointCableFt);
  }
}

/** Starting helix per cable section for this context. */
export function startingHelix(route: PlantRoute, ctx: Pick<CalibrateCtx, 'lambdaNm' | 'nominalHelixPct' | 'helixPcts' | 'helixByName' | 'useMarks'>): number[] {
  const m = buildCableModel(route, { lambdaNm: ctx.lambdaNm, helixPct: ctx.nominalHelixPct, helixPcts: ctx.helixPcts, helixByName: ctx.helixByName, useMarks: ctx.useMarks });
  return m.cables.map((c) => c.helixPct);
}

/** Models with cable `k`'s helix at 0 and at 4%, the others at `base`. */
function pairModels(route: PlantRoute, ctx: CalibrateCtx, base: number[], k: number): [CableModel, CableModel] {
  const at = (v: number) => base.map((x, i) => (i === k ? v : x));
  return [
    buildCableModel(route, { lambdaNm: ctx.lambdaNm, helixPcts: at(0), useMarks: ctx.useMarks }),
    buildCableModel(route, { lambdaNm: ctx.lambdaNm, helixPcts: at(H1 * 100), useMarks: ctx.useMarks }),
  ];
}

/** Is A-referenced sheath `cab` in cable section k, for fitting from the shooting end (a boundary splice goes with the cable nearer the OTDR)? */
function inSection(m: CableModel, k: number, cab: number, dir: 'A' | 'B'): boolean {
  const c = m.cables[k];
  const n = m.cables.length;
  if (n === 1) return true;
  if (dir === 'A') return (k === 0 ? cab >= -1e-9 : cab > c.fromCableFt + 1e-9) && (k === n - 1 || cab <= c.toCableFt + 1e-9);
  return (k === 0 || cab >= c.fromCableFt - 1e-9) && (k === n - 1 ? cab <= c.toCableFt + 1e-9 : cab < c.toCableFt - 1e-9);
}

/**
 * Known points with their affine display coefficients for this shot. With `section`, the coefficients
 * are for that cable's helix (the others at `base`), and only points inside that cable are returned.
 */
export function knownPoints(route: PlantRoute, ctx: CalibrateCtx, which: 'auto' | 'all' = 'auto', section?: { index: number; base: number[] }): KnownPoint[] {
  const shot = { iorUsed: ctx.iorUsed, launchM: ctx.launchM, direction: ctx.direction };
  const base = section?.base ?? startingHelix(route, ctx);
  const k = section?.index ?? 0;
  const [m0, m1] = pairModels(route, ctx, base, k);
  const S = m0.structures;
  const specs: Array<{ structureId: string; kind: KnownKind; label: string; cableFt: number | null; accepts: TraceEventType[] }> = [];
  const first = S[0];
  const last = S[S.length - 1];
  if (m0.ifcM > 0) specs.push({ structureId: first.id, kind: 'entrance-splice', label: `entrance splice at ${first.id}`, cableFt: 0, accepts: SPLICE_TYPES });
  for (const o of S) {
    if (o.i === 0) continue;
    if (o.s.splice && o.spliceCableFt !== null) specs.push({ structureId: o.id, kind: 'splice', label: `${o.s.splice.id} at ${o.id}`, cableFt: o.spliceCableFt, accepts: SPLICE_TYPES });
    if (o.s.patch) specs.push({ structureId: o.id, kind: 'patch', label: `patch at ${o.id}`, cableFt: o.pointCableFt, accepts: PATCH_TYPES });
  }
  if (m0.bIfcM > 0) specs.push({ structureId: last.id, kind: 'entrance-splice', label: `entrance splice at ${last.id}`, cableFt: m0.endCableFt, accepts: SPLICE_TYPES });
  if (which === 'all') {
    specs.push({ structureId: first.id, kind: 'fdp', label: `FDP at ${first.id}`, cableFt: null, accepts: ['reflective', 'launch', 'front', 'nonreflective', 'unknown'] });
    specs.push({ structureId: last.id, kind: 'far-end', label: `far end at ${last.id}`, cableFt: null, accepts: ['end', 'reflective', 'unknown'] });
  }
  const dir = ctx.direction === 'B' ? 'B' : 'A';
  return specs
    .filter((sp) => !section || m0.cables.length === 1 || (sp.cableFt !== null && inSection(m0, k, sp.cableFt, dir)))
    .map((sp) => {
      const a = displayForFiberA(m0, fiberOf(m0, sp), shot);
      const d1 = displayForFiberA(m1, fiberOf(m1, sp), shot);
      const b = (d1 - a) / H1;
      return { ...sp, a, b, sensitive: Math.abs(b) * 0.001 > 0.05, accepts: sp.accepts }; // sensitive: > 5 cm per 0.1% of helix
    });
}

interface Pair { k: KnownPoint; ev: TraceEvent; r: number }

function matchAt(h: number, known: KnownPoint[], evs: TraceEvent[], tol: number): Pair[] {
  const cands: Pair[] = [];
  for (const k of known) {
    const e = k.a + k.b * h;
    for (const ev of evs) {
      if (!fits(k, ev)) continue;
      const r = ev.xM - e;
      if (Math.abs(r) <= tol) cands.push({ k, ev, r });
    }
  }
  cands.sort((p, q) => Math.abs(p.r) - Math.abs(q.r));
  const usedK = new Set<KnownPoint>();
  const usedE = new Set<TraceEvent>();
  const out: Pair[] = [];
  for (const c of cands) {
    if (usedK.has(c.k) || usedE.has(c.ev)) continue;
    usedK.add(c.k);
    usedE.add(c.ev);
    out.push(c);
  }
  return out;
}

function lsFit(pairs: Array<{ k: KnownPoint; obs: number }>, lo: number, hi: number): number | null {
  let num = 0;
  let den = 0;
  for (const p of pairs) {
    if (!p.k.sensitive) continue;
    num += p.k.b * (p.obs - p.k.a);
    den += p.k.b * p.k.b;
  }
  if (den <= 0) return null;
  return Math.max(lo, Math.min(hi, num / den));
}

const rms = (v: number[]) => (v.length ? Math.sqrt(v.reduce((s, x) => s + x * x, 0) / v.length) : 0);

type Row = Calibration['matched'][number];
interface Fit { used: boolean; hPct: number; matched: Row[]; note: string; tolPct: number | null }

interface FitCtx { tol: number; minGain: number; spacing: number; hNom: number; hHi: number; sigH: number }

/** Fit one cable's helix to manual references. */
function fitRefs(pairs: Array<{ k: KnownPoint; obs: number }>, notes: string[], f: FitCtx): Fit {
  const { hNom, hHi, spacing } = f;
  const nominal = hNom * 100;
  const h = lsFit(pairs, 0, hHi);
  if (h === null) {
    const matched = pairs.map((p) => ({ structureId: p.k.structureId, displayM: round(p.obs, 2), expectedDisplayM: round(p.k.a + p.k.b * hNom, 2), residualM: round(p.obs - (p.k.a + p.k.b * hNom), 2) }));
    return { used: false, hPct: nominal, matched, note: `Not used: none of the references depends on the helix factor (the FDP and the entrance splice sit at fixed fiber distances).${notes.length ? ' ' + notes.join('; ') + '.' : ''}`, tolPct: null };
  }
  const matched = pairs.map((p) => ({ structureId: p.k.structureId, displayM: round(p.obs, 2), expectedDisplayM: round(p.k.a + p.k.b * h, 2), residualM: round(p.obs - (p.k.a + p.k.b * h), 2) }));
  const rFit = rms(pairs.map((p) => p.obs - (p.k.a + p.k.b * h)));
  const rNom = rms(pairs.map((p) => p.obs - (p.k.a + p.k.b * hNom)));
  const bMax = Math.max(...pairs.filter((p) => p.k.sensitive).map((p) => Math.abs(p.k.b)));
  const bound = h <= 0 || h >= hHi ? ` The fit hit the ${h <= 0 ? '0%' : `${hHi * 100}%`} bound: check that the references are the right events.` : '';
  return {
    used: true, hPct: h * 100, matched,
    note: `Helix ${fmt(h * 100, 2)}% fitted to ${pairs.length} reference${pairs.length > 1 ? 's' : ''} given by the tech (as-built ${fmt(nominal, 2)}%; residual ${fmt(rFit, 2)} m RMS vs ${fmt(rNom, 2)} m).${bound}${notes.length ? ' ' + notes.join('; ') + '.' : ''}`,
    tolPct: Math.max(0.02, (100 * Math.max(rFit, spacing, 0.25)) / bMax),
  };
}

/** Fit one cable's helix to trace events matched against its known points. */
function fitAuto(known: KnownPoint[], evs: TraceEvent[], f: FitCtx): Fit {
  const { tol, minGain, spacing, hNom, hHi, sigH } = f;
  const nominal = hNom * 100;
  const no = (note: string, matched: Row[] = []): Fit => ({ used: false, hPct: nominal, matched, note, tolPct: null });
  const sens = known.filter((k) => k.sensitive);
  if (!evs.length || !known.length) {
    return no(!known.length ? 'Not used: the route has no splice cases or patch points to check against.' : 'Not used: no usable events on the trace to check against the known splice cases and patch points.');
  }
  if (!sens.length) return no('Not used: the only known points (entrance splice) do not depend on the helix factor.');
  const bMaxAll = Math.max(...sens.map((k) => Math.abs(k.b)));
  const step = Math.min(1e-4, Math.max(2e-6, tol / (2 * bMaxAll)));
  let best: { h: number; nS: number; nA: number; cost: number } | null = null;
  for (let h = 0; h <= hHi + 1e-12; h += step) {
    const pairs = matchAt(h, known, evs, tol);
    const nS = pairs.filter((p) => p.k.sensitive).length;
    const cost = pairs.reduce((s, p) => s + (p.r / tol) ** 2, 0) + ((h - hNom) / sigH) ** 2 * 0.01;
    if (!best || nS > best.nS || (nS === best.nS && (pairs.length > best.nA || (pairs.length === best.nA && cost < best.cost)))) best = { h, nS, nA: pairs.length, cost };
  }
  if (!best || best.nS === 0) {
    return no(`Not used: no trace event lines up with a splice case or patch point for any helix factor from 0 to ${hHi * 100}% (match window +/-${fmt(tol, 1)} m).`);
  }
  let h = best.h;
  let pairs = matchAt(h, known, evs, tol);
  for (let it = 0; it < 6; it++) {
    const hn = lsFit(pairs.map((p) => ({ k: p.k, obs: p.ev.xM })), 0, hHi);
    if (hn === null) break;
    const np = matchAt(hn, known, evs, tol);
    const nsOld = pairs.filter((p) => p.k.sensitive).length;
    const nsNew = np.filter((p) => p.k.sensitive).length;
    if (nsNew < nsOld) break;
    const same = np.length === pairs.length && np.every((p, i) => p.k === pairs[i].k && p.ev === pairs[i].ev);
    h = hn;
    pairs = np;
    if (same) break;
  }
  pairs.sort((p, q) => p.k.a - q.k.a);
  const resid = pairs.map((p) => p.ev.xM - (p.k.a + p.k.b * h));
  const residNom = pairs.map((p) => p.ev.xM - (p.k.a + p.k.b * hNom));
  const rFit = rms(resid);
  const rNom = rms(residNom);
  const solid = pairs.filter((p, i) => {
    if (!p.k.sensitive || Math.abs(resid[i]) > tol / 2) return false;
    const e = p.k.a + p.k.b * h;
    const rivals = evs.filter((ev) => fits(p.k, ev) && Math.abs(ev.xM - e) <= tol).length;
    const strong = p.ev.type === 'reflective' || Math.abs(p.ev.lossDb ?? 0) >= 0.02 || p.ev.role === 'patch' || p.ev.role === 'splice';
    return rivals === 1 && strong;
  });
  const matched = pairs.map((p, i) => ({ structureId: p.k.structureId, displayM: round(p.ev.xM, 2), expectedDisplayM: round(p.k.a + p.k.b * h, 2), residualM: round(resid[i], 2) }));
  const names = pairs.map((p) => p.k.label);
  const list = names.length > 4 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  if (!solid.length) {
    return no(`Not used: ${pairs.length} possible match${pairs.length > 1 ? 'es' : ''} (${list}) but none is solid (unambiguous, helix-sensitive, a real loss or reflection, within +/-${fmt(tol / 2, 1)} m).`, matched);
  }
  const gain = rNom - rFit;
  if (gain < minGain || rFit > 0.5 * rNom) {
    return no(`Not used: the as-built helix ${fmt(nominal, 2)}% already fits ${list} (${fmt(rNom, 2)} m RMS; the best fit ${fmt(h * 100, 2)}% would only reach ${fmt(rFit, 2)} m).`,
      pairs.map((p, i) => ({ ...matched[i], expectedDisplayM: round(p.k.a + p.k.b * hNom, 2), residualM: round(residNom[i], 2) })));
  }
  const bMax = Math.max(...solid.map((p) => Math.abs(p.k.b)));
  const bound = h <= 0 || h >= hHi - 1e-9 ? ` The fit sits on the ${h <= 0 ? '0%' : `${hHi * 100}%`} bound; treat it with suspicion.` : '';
  return {
    used: true, hPct: h * 100, matched,
    note: `Helix ${fmt(h * 100, 2)}% fitted to ${pairs.length} known point${pairs.length > 1 ? 's' : ''} on the trace (${list}); ${solid.length} solid. Residual ${fmt(rFit, 2)} m RMS vs ${fmt(rNom, 2)} m with the as-built ${fmt(nominal, 2)}%.${bound}`,
    tolPct: Math.max(0.02, (100 * Math.max(rFit, spacing, 0.25)) / bMax),
  };
}

/** Calibrate the helix factor. Contract shape; see calibrateHelixDetailed for the per-cable values and tolerances. */
export function calibrateHelix(route: PlantRoute, events: TraceEvent[], ctx: CalibrateCtx): Calibration {
  return calibrateHelixDetailed(route, events, ctx).calibration;
}

export function calibrateHelixDetailed(route: PlantRoute, events: TraceEvent[], ctx: CalibrateCtx): CalibrationDetail {
  const start = startingHelix(route, ctx);
  const nCables = start.length;
  const hHi = (ctx.maxHelixPct ?? 4) / 100;
  const spacing = ctx.spacingM && ctx.spacingM > 0 ? ctx.spacingM : 0;
  const W = ctx.resolutionM && ctx.resolutionM > 0 ? ctx.resolutionM : 0;
  const tol = Math.max(2, 3 * spacing, 0.5 * W);
  const minGain = Math.max(1, 2 * spacing, W / 4);
  const dir = ctx.direction === 'B' ? 'B' : 'A';
  const base0 = buildCableModel(route, { lambdaNm: ctx.lambdaNm, helixPcts: start, useMarks: ctx.useMarks });
  const order = [...Array(nCables).keys()];
  if (dir === 'B') order.reverse();
  const current = [...start];
  const fits: Array<Fit | null> = new Array(nCables).fill(null);

  // manual refs grouped by the cable they sit in
  const refPoints: Array<{ ref: { displayM: number; structureId: string }; cab: number | null }> = [];
  const missing: string[] = [];
  if (ctx.refs && ctx.refs.length) {
    for (const ref of ctx.refs) {
      const o = base0.byId.get(ref.structureId);
      if (!o) missing.push(`${ref.structureId} is not on this route`);
      else refPoints.push({ ref, cab: o.spliceCableFt ?? o.pointCableFt });
    }
  }
  const launch = ctx.launchM && ctx.launchM > 0 ? ctx.launchM : 0;
  const excl = ctx.excludeM ?? [];
  const evs = (events ?? []).filter((e) =>
    Number.isFinite(e.xM) && e.xM > launch + 1 &&
    !['front', 'launch', 'end', 'splitter'].includes(e.type) &&
    !e.flags?.includes('possible-ghost') && !e.flags?.includes('in-noise') && !e.flags?.includes('ignored') &&
    !excl.some((x) => Math.abs(x - e.xM) <= tol));

  for (const k of order) {
    const c = base0.cables[k];
    const f: FitCtx = { tol, minGain, spacing, hNom: current[k] / 100, hHi, sigH: (c.helixTolPct / 100) || 0.003 };
    if (ctx.refs && ctx.refs.length) {
      const mine = nCables === 1 ? refPoints : refPoints.filter((r) => r.cab !== null && inSection(base0, k, r.cab, dir));
      const notes: string[] = nCables === 1 || k === order[0] ? [...missing] : [];
      const pairs: Array<{ k: KnownPoint; obs: number }> = [];
      for (const r of mine) {
        const kp = knownForStructure(route, ctx, r.ref.structureId, { index: k, base: current });
        if (!kp) continue;
        if (kp.kind === 'storage') notes.push(`${r.ref.structureId} has no splice or patch; used the middle of its stored cable`);
        pairs.push({ k: kp, obs: r.ref.displayM });
      }
      if (nCables > 1 && !pairs.length) {
        fits[k] = { used: false, hPct: current[k], matched: [], note: `no reference in ${c.name}; kept ${fmt(current[k], 2)}%`, tolPct: null };
        continue;
      }
      fits[k] = fitRefs(pairs, notes, f);
    } else {
      const known = knownPoints(route, ctx, 'auto', { index: k, base: current });
      fits[k] = fitAuto(known, evs, f);
    }
    const ft = fits[k] as Fit;
    if (ft.used) current[k] = ft.hPct;
  }

  const f0 = fits[0] as Fit;
  if (nCables === 1) {
    return { calibration: { used: f0.used, helixFactorPct: round(f0.hPct, 4), matched: f0.matched, note: f0.note }, tolPct: f0.tolPct, tolPcts: [f0.tolPct], helixPcts: [...current], tolM: tol };
  }
  const used = fits.some((x) => x?.used);
  const sections = base0.cables.map((c, k) => {
    const ft = fits[k] as Fit;
    return { cable: c.name, used: ft.used, helixFactorPct: round(ft.used ? ft.hPct : current[k], 4), asBuiltHelixPct: round(start[k], 4), matched: ft.matched.length, note: ft.note };
  });
  const note = sections.map((x) => `${x.cable}: ${x.note}`).join(' ');
  return {
    calibration: { used, helixFactorPct: round(current[0], 4), matched: fits.flatMap((x) => x?.matched ?? []), note, sections },
    tolPct: f0.tolPct,
    tolPcts: fits.map((x) => (x?.used ? x.tolPct : null)),
    helixPcts: [...current],
    tolM: tol,
  };
}

/**
 * The known point a tech means by "this event is structure X": its splice, else its patch; the far
 * end of the route (the FDP at the other end) for the structure at the far end of the shot; the
 * entrance splice (or FDP) for the structure at the shooting end; else the middle of its stored cable.
 * With `section`, the coefficients are for that cable's helix.
 */
export function knownForStructure(route: PlantRoute, ctx: CalibrateCtx, structureId: string, section?: { index: number; base: number[] }): KnownPoint | null {
  const base = section?.base ?? startingHelix(route, ctx);
  const [m0, m1] = pairModels(route, ctx, base, section?.index ?? 0);
  const o = m0.byId.get(structureId);
  if (!o) return null;
  const lastI = m0.structures.length - 1;
  const fromB = ctx.direction === 'B';
  let kind: KnownKind;
  let label: string;
  if ((o.i === 0 && fromB) || (o.i === lastI && !fromB)) {
    kind = 'far-end';
    label = `far end (FDP) at ${o.id}`;
  } else if (o.i === 0 || o.i === lastI) {
    const ifc = o.i === 0 ? m0.ifcM : m0.bIfcM;
    kind = ifc > 0 ? 'entrance-splice' : 'fdp';
    label = `${kind === 'fdp' ? 'FDP' : 'entrance splice'} at ${o.id}`;
  } else if (o.s.splice && o.spliceCableFt !== null) {
    kind = 'splice';
    label = `${o.s.splice.id} at ${o.id}`;
  } else if (o.s.patch) {
    kind = 'patch';
    label = `patch at ${o.id}`;
  } else {
    kind = 'storage';
    label = `middle of the stored cable at ${o.id}`;
  }
  const spec = { structureId, kind };
  const shot = { iorUsed: ctx.iorUsed, launchM: ctx.launchM, direction: ctx.direction };
  const a = displayForFiberA(m0, fiberOf(m0, spec), shot);
  const b = (displayForFiberA(m1, fiberOf(m1, spec), shot) - a) / H1;
  return { structureId, kind, label, cableFt: kind === 'splice' ? o.spliceCableFt : o.pointCableFt, a, b, sensitive: Math.abs(b) * 0.001 > 0.05, accepts: [] };
}
