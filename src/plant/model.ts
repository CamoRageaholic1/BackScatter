/**
 * The cable model: where every structure, slack loop, splice case and reel change sits along the
 * sheath and along the fiber, for given helix factors and a wavelength.
 * Owner: locate agent. Used by locate, calibration, validation and the providers.
 *
 * Coordinates (all A-referenced):
 *   fiber m  : fiber meters from the A-end FDP (0 = the FDP connector).
 *   cable ft : sheath feet from the A-end entrance splice (0 = entrance splice, IFC side excluded),
 *              summed over every cable the strand runs in.
 *   ground ft: ground feet from the A-end structure along the pole line.
 *
 * Cable sections: a route is one cable (route.cable) unless a splice starts a new one
 * (splice.cableAfter: a feeder handing the strand to a distribution cable, with its own count, fiber
 * type, helix factor, sag and group index). Each section has its own helix, so
 *   fiber = IFC + sum over sections of (sheath in the section) x (1 + that section's helix).
 * The IFC is inside-plant cable whose listed length is taken as fiber length (helix negligible).
 *
 * Inside each structure, in cable order (the Backscatter route model's convention):
 *   arriving span -> riser -> slack -> [coil-in -> splice point -> coil-out]
 * Splice coil footage: coilFtEachSide is stored on each side of the case (the Backscatter convention;
 * the deprecated coilFt means the same); coilFtTotal is the total stored at the closure and is split
 * evenly, half before and half after the splice point. A new cable starts at the splice point, so the
 * B-side coil is the new cable. A patch point without a splice sits in the middle of the stored cable.
 * Structure 0 (A end): entrance splice at cable 0 -> entrance coil -> its own riser/slack, if any.
 * Last structure (B end): its riser/slack/coils, then the B entrance coil and B IFC (if given).
 */
import type { PlantRoute, RouteStructure, StructureKind } from '../contract.js';
import { FT_M, fiberTypeKey, pickGroupIndex, round, wavelengthFiberMismatch } from './fiber.js';

export const DEFAULT_HELIX_TOL_PCT = 0.3;
export const DEFAULT_SAG_PCT = 0.15;
export const DEFAULT_SAG_TOL_PCT = 0.1;
export const DEFAULT_MARK_TOL_PCT = 1.0;

const UG_KINDS: ReadonlySet<StructureKind> = new Set<StructureKind>(['hut', 'handhole', 'manhole', 'vault', 'cabinet', 'pedestal', 'building']);

export type PartName = 'entrance-coil' | 'riser' | 'slack' | 'coil-in' | 'coil-out' | 'b-entrance-coil';

export type CoilSource = 'each-side' | 'total' | 'coilFt (deprecated, each side)' | 'none';

export interface ModelStructure {
  i: number;
  id: string;
  kind: StructureKind;
  label: string;
  s: RouteStructure;
  groundFt: number;
  spanFt: number;
  spanType: 'aerial' | 'ug';
  spanTypeDefaulted: boolean;
  spanCableFt: number;              // sheath of the arriving span (after the useMarks warp, if any)
  cableInFt: number;                // sheath at arrival (after the arriving span)
  cableOutFt: number;               // sheath leaving
  riserFt: number;
  slackFt: number;
  coilFt: number;                   // splice coil on EACH side of the case (0 without a splice); entrance coil for structure 0
  coilSource: CoilSource;           // which as-built field gave the coil footage
  spliceCableFt: number | null;     // splice point (structure 0: the entrance splice at 0)
  pointCableFt: number;             // known point: splice, else patch / middle of the stored cable
  parts: Array<{ part: PartName; from: number; to: number }>;
  reelIn: string;
  reelOut: string;
  section: number;                  // cable section of the arriving span / stored cable (the B-side coil is in the next one)
}

/** A cable the strand runs in, between the A entrance splice / a splice case and the next change. */
export interface CableSection {
  index: number;
  name: string;
  fiberType: string;
  count?: number;
  helixPct: number;
  h: number;
  helixSource: string;              // 'as-built' | 'override' | 'calibrated' ...
  helixTolPct: number;
  sagPct: number;
  sag: number;
  n: number;                        // group index at the model wavelength
  nSource: string;
  startsAt: string;                 // structure id (the A end, or the splice case that starts it)
  spliceId: string | null;
  fromCableFt: number;
  toCableFt: number;
  fromFiberM: number;
  toFiberM: number;
}

export interface GiSection { fromM: number; toM: number; n: number; label: string; source: string }

export interface MarkRef { cableFt: number; mark: number; structureId: string; kind: 'recorded-in' | 'recorded-out' | 'reel-start' }

export interface ReelSection {
  reel: string;
  fromCableFt: number;
  toCableFt: number;
  startAt: string;                  // structure id where the section starts (splice case / A end)
  refs: MarkRef[];                  // jacket marks known in this section (recorded, or the reel start at a splice)
  declaredDir: 1 | -1 | null;
  dir: 1 | -1 | null;               // inferred from the recorded marks when two or more exist, else declared
  dirSource: 'marks' | 'declared' | 'unknown';
}

export interface ModelOptions {
  lambdaNm: number;
  helixPct?: number;                // the first cable's helix (route.cable); default route.cable.helixFactorPct
  helixPcts?: Array<number | undefined>; // per cable section, by index (wins over helixPct / helixByName)
  helixByName?: Record<string, number>;  // per cable section, by cable name
  useMarks?: boolean;               // warp sheath positions so the footage between recorded marks equals the mark difference
}

export interface CableModel {
  route: PlantRoute;
  helixPct: number;                 // first cable section (kept for single-cable callers)
  h: number;
  sagPct: number;
  sag: number;
  lambdaNm: number;
  ifcFt: number;
  ifcM: number;
  entranceCoilFt: number;
  bEntranceCoilFt: number;
  bIfcFt: number;
  bIfcM: number;
  structures: ModelStructure[];
  cables: CableSection[];           // one per cable the strand runs in, A to B
  endCableFt: number;               // A entrance splice to B entrance splice (sheath)
  totalGroundFt: number;
  totalFiberM: number;              // A FDP to B FDP (fiber)
  sections: GiSection[];            // group index sections along the fiber
  nCable: number;                   // first cable's group index
  nCableSource: string;
  reels: ReelSection[];
  warnings: string[];               // group index fallbacks, defaulted span types, mark direction conflicts
  markWarp: boolean;
  byId: Map<string, ModelStructure>;
}

export function defaultSpanType(prev: RouteStructure | undefined, s: RouteStructure): 'aerial' | 'ug' {
  if (UG_KINDS.has(s.kind) || (prev && UG_KINDS.has(prev.kind))) return 'ug';
  return 'aerial';
}

const nz = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** Splice coil footage on each side of a case, and which field gave it. */
export function spliceCoil(sp: RouteStructure['splice'] | undefined): { each: number; source: CoilSource; total: number } {
  if (!sp) return { each: 0, source: 'none', total: 0 };
  if (typeof sp.coilFtEachSide === 'number') return { each: nz(sp.coilFtEachSide), source: 'each-side', total: 2 * nz(sp.coilFtEachSide) };
  if (typeof sp.coilFtTotal === 'number') return { each: nz(sp.coilFtTotal) / 2, source: 'total', total: nz(sp.coilFtTotal) };
  if (typeof sp.coilFt === 'number') return { each: nz(sp.coilFt), source: 'coilFt (deprecated, each side)', total: 2 * nz(sp.coilFt) };
  return { each: 0, source: 'none', total: 0 };
}

export function buildCableModel(route: PlantRoute, opts: ModelOptions): CableModel {
  const warnings: string[] = [];
  const S = route.structures;
  if (!S || !S.length) throw new Error(`Route ${route.id} has no structures.`);
  const ifcFt = nz(route.insidePlant?.ifcFt);
  const sp0 = S[0].splice;
  const entranceCoilFt = nz(route.insidePlant?.entranceCoilFt ?? sp0?.coilFtTotal ?? sp0?.coilFtEachSide ?? sp0?.coilFt);
  const bEntranceCoilFt = nz(route.insidePlant?.bEntranceCoilFt);
  const bIfcFt = nz(route.insidePlant?.bIfcFt);
  const lam = opts.lambdaNm;

  // ---- cable sections (specs; positions filled in below)
  const cables: CableSection[] = [];
  const helixFor = (k: number, name: string, asBuilt: number): { pct: number; src: string } => {
    const byIdx = opts.helixPcts?.[k];
    if (typeof byIdx === 'number') return { pct: byIdx, src: 'given for this locate' };
    if (opts.helixByName && typeof opts.helixByName[name] === 'number') return { pct: opts.helixByName[name], src: 'given for this locate' };
    if (k === 0 && typeof opts.helixPct === 'number') return { pct: opts.helixPct, src: 'given for this locate' };
    return { pct: asBuilt, src: 'as-built cable spec' };
  };
  const addCable = (spec: { name: string; fiberType: string; count?: number; helixFactorPct: number; helixTolPct?: number; sagPct?: number; groupIndex?: Partial<Record<number, number>>; spec?: string },
    startsAt: string, spliceId: string | null, inheritSag: number) => {
    const k = cables.length;
    const hx = helixFor(k, spec.name, spec.helixFactorPct);
    const sagPct = spec.sagPct ?? inheritSag;
    const what = k === 0 ? 'the cable' : `cable ${spec.name}`;
    // a multimode wavelength on a singlemode cable (or the reverse) is said first, before the group index fallbacks
    const mismatch = wavelengthFiberMismatch(spec.fiberType, spec.groupIndex, lam, what, spec.spec);
    if (mismatch) warnings.push(mismatch);
    const pick = pickGroupIndex(spec.groupIndex, spec.fiberType, lam, what);
    if (pick.warning) warnings.push(pick.warning);
    cables.push({
      index: k, name: spec.name, fiberType: spec.fiberType, count: spec.count, helixPct: hx.pct, h: hx.pct / 100, helixSource: hx.src,
      helixTolPct: spec.helixTolPct ?? route.cable.helixTolPct ?? DEFAULT_HELIX_TOL_PCT, sagPct, sag: sagPct / 100, n: pick.n, nSource: pick.source,
      startsAt, spliceId, fromCableFt: 0, toCableFt: 0, fromFiberM: 0, toFiberM: 0,
    });
  };
  addCable(route.cable, S[0].id, null, route.cable.sagPct ?? DEFAULT_SAG_PCT);

  // ---- structures along the sheath
  const out: ModelStructure[] = [];
  const cableStartAt: number[] = [0];     // structure index whose splice starts each cable (0 for the first)
  let g = 0;
  let cab = 0;
  let defaulted = 0;
  for (let i = 0; i < S.length; i++) {
    const s = S[i];
    const prev = i > 0 ? S[i - 1] : undefined;
    const riser = nz(s.riserFt);
    const slack = nz(s.slackFt);
    const cur = cables[cables.length - 1];
    let spanFt = 0;
    let spanType: 'aerial' | 'ug' = 'ug';
    let spanTypeDefaulted = false;
    let spanCableFt = 0;
    const parts: ModelStructure['parts'] = [];
    let cableIn: number;
    let spliceAt: number | null = null;
    let point: number;
    let coil = 0;
    let coilSource: CoilSource = 'none';
    if (i === 0) {
      cableIn = 0;
      spliceAt = 0;
      point = 0;
      coil = entranceCoilFt;
      let c = 0;
      if (coil > 0) parts.push({ part: 'entrance-coil', from: c, to: (c += coil) });
      if (riser > 0) parts.push({ part: 'riser', from: c, to: (c += riser) });
      if (slack > 0) parts.push({ part: 'slack', from: c, to: (c += slack) });
      cab = c;
    } else {
      spanFt = nz(s.spanFt);
      if (s.spanType === 'aerial' || s.spanType === 'ug') spanType = s.spanType;
      else {
        spanType = defaultSpanType(prev, s);
        spanTypeDefaulted = true;
        defaulted++;
      }
      spanCableFt = typeof s.spanCableFt === 'number' && Number.isFinite(s.spanCableFt) && s.spanCableFt >= 0 ? s.spanCableFt : spanFt * (spanType === 'aerial' ? 1 + cur.sag : 1);
      g += spanFt;
      cab += spanCableFt;
      cableIn = cab;
      let c = cab;
      if (riser > 0) parts.push({ part: 'riser', from: c, to: (c += riser) });
      if (slack > 0) parts.push({ part: 'slack', from: c, to: (c += slack) });
      if (s.splice) {
        const sc = spliceCoil(s.splice);
        coil = sc.each;
        coilSource = sc.source;
        if (coil > 0) parts.push({ part: 'coil-in', from: c, to: (c += coil) });
        spliceAt = c;
        point = c;
        if (coil > 0) parts.push({ part: 'coil-out', from: c, to: (c += coil) });
      } else {
        point = cableIn + riser + slack / 2;
      }
      cab = c;
    }
    out.push({
      i, id: s.id, kind: s.kind, label: s.label || s.id, s, groundFt: g, spanFt, spanType, spanTypeDefaulted, spanCableFt,
      cableInFt: cableIn, cableOutFt: cab, riserFt: riser, slackFt: slack, coilFt: coil, coilSource, spliceCableFt: spliceAt, pointCableFt: point,
      parts, reelIn: '', reelOut: '', section: cables.length - 1,
    });
    // a splice that hands the strand to another cable: the spans after it use that cable's sag
    if (i > 0 && i < S.length - 1 && s.splice?.cableAfter) {
      addCable(s.splice.cableAfter, s.id, s.splice.id, cur.sagPct);
      cableStartAt.push(i);
    }
  }
  const last = out[out.length - 1];
  if (bEntranceCoilFt > 0) last.parts.push({ part: 'b-entrance-coil', from: last.cableOutFt, to: last.cableOutFt + bEntranceCoilFt });
  if (defaulted) warnings.push(`${defaulted} span${defaulted > 1 ? 's have' : ' has'} no spanType; assumed UG when either end is a hut, handhole, manhole, vault, cabinet, pedestal or building, else aerial.`);

  // ---- reels and jacket marks (a new cable is a new reel)
  const reels = buildReels(route, out, last.cableOutFt + bEntranceCoilFt, warnings);

  // ---- optional warp: sheath between recorded marks on the same reel = mark difference
  let markWarp = false;
  if (opts.useMarks) {
    const knots = warpKnots(reels);
    if (knots.length > 2) {
      markWarp = true;
      const w = (c: number) => applyWarp(knots, c);
      for (const o of out) {
        o.cableInFt = w(o.cableInFt);
        o.cableOutFt = w(o.cableOutFt);
        o.pointCableFt = w(o.pointCableFt);
        if (o.spliceCableFt !== null) o.spliceCableFt = w(o.spliceCableFt);
        for (const p of o.parts) {
          p.from = w(p.from);
          p.to = w(p.to);
        }
      }
      for (let k = 1; k < out.length; k++) out[k].spanCableFt = out[k].cableInFt - out[k - 1].cableOutFt;
      for (const r of reels) {
        r.fromCableFt = w(r.fromCableFt);
        r.toCableFt = w(r.toCableFt);
        for (const ref of r.refs) ref.cableFt = w(ref.cableFt);
      }
    }
  }
  const endCableFt = last.cableOutFt + bEntranceCoilFt;

  // ---- cable section bounds (sheath and fiber)
  const ifcM = ifcFt * FT_M;
  const bIfcM = bIfcFt * FT_M;
  cables.forEach((c, k) => {
    c.fromCableFt = k === 0 ? 0 : (out[cableStartAt[k]].spliceCableFt as number);
    c.toCableFt = k + 1 < cables.length ? (out[cableStartAt[k + 1]].spliceCableFt as number) : endCableFt;
    c.fromFiberM = k === 0 ? ifcM : cables[k - 1].toFiberM;
    c.toFiberM = c.fromFiberM + (c.toCableFt - c.fromCableFt) * (1 + c.h) * FT_M;
  });
  const fiberAt = (c: number) => fiberAtCableIn(cables, ifcM, c);

  // ---- group index sections along the fiber
  const cablePick = { n: cables[0].n, source: cables[0].nSource };
  const ifcPick = route.insidePlant?.groupIndex ? pickGroupIndex(route.insidePlant.groupIndex, route.cable.fiberType, lam, 'the IFC') : null;
  if (ifcPick?.warning) warnings.push(ifcPick.warning);
  const nIfc = ifcPick ? ifcPick.n : cablePick.n;
  const ifcSrc = ifcPick ? ifcPick.source : cablePick.source;
  const sections: GiSection[] = [];
  if (ifcM > 0) sections.push({ fromM: 0, toM: ifcM, n: nIfc, label: 'IFC (A end)', source: ifcSrc });
  let curN = cablePick.n;
  let curType = fiberTypeKey(route.cable.fiberType) ?? route.cable.fiberType;
  let curCableType = curType;
  let curFrom = ifcM;
  let curLabel = `${route.cable.fiberType} cable`;
  let curSrc = cablePick.source;
  let curCable = 0;
  for (const o of out) {
    const sp = o.s.splice;
    if (o.i === 0 || !sp || o.spliceCableFt === null) continue;
    let n: number;
    let label: string;
    let src: string;
    let type: string;
    const k = cables.findIndex((c) => c.spliceId === sp.id && c.startsAt === o.id);
    if (k > 0) {
      // a new cable: its own fiber type and group index
      const c = cables[k];
      curCable = k;
      type = fiberTypeKey(c.fiberType) ?? c.fiberType;
      curCableType = type;
      n = c.n;
      src = c.nSource;
      label = `${c.name} (${c.fiberType}) after ${sp.id} (${o.id})`;
    } else {
      if (!sp.fiberTypeAfter && !sp.groupIndexAfter) continue;
      type = sp.fiberTypeAfter ? fiberTypeKey(sp.fiberTypeAfter) ?? sp.fiberTypeAfter : curType;
      if (!sp.groupIndexAfter && type === curType) continue;
      if (sp.fiberTypeAfter) {
        const mismatch = wavelengthFiberMismatch(sp.fiberTypeAfter, sp.groupIndexAfter, lam, `the fiber after ${sp.id}`);
        if (mismatch) warnings.push(mismatch);
      }
      const pick = sp.groupIndexAfter ? pickGroupIndex(sp.groupIndexAfter, type, lam, `the fiber after ${sp.id}`)
        : type === curCableType ? { n: cables[curCable].n, source: cables[curCable].nSource, warning: null }
          : pickGroupIndex(undefined, type, lam, `the ${type} fiber after ${sp.id}`);
      if (pick.warning) warnings.push(pick.warning);
      n = pick.n;
      src = pick.source;
      label = `${sp.fiberTypeAfter ?? type} after ${sp.id} (${o.id})`;
    }
    const at = fiberAt(o.spliceCableFt);
    if (at > curFrom) sections.push({ fromM: curFrom, toM: at, n: curN, label: curLabel, source: curSrc });
    curFrom = at;
    curN = n;
    curType = type;
    curLabel = label;
    curSrc = src;
  }
  const ospEnd = fiberAt(endCableFt);
  sections.push({ fromM: curFrom, toM: ospEnd, n: curN, label: curLabel, source: curSrc });
  if (bIfcM > 0) sections.push({ fromM: ospEnd, toM: ospEnd + bIfcM, n: nIfc, label: 'IFC (B end)', source: ifcSrc });
  const totalFiberM = ospEnd + bIfcM;

  // reel labels per structure
  for (const o of out) {
    o.reelIn = reelAt(reels, o.cableInFt)?.reel ?? '';
    o.reelOut = reelAt(reels, Math.max(o.cableInFt, o.cableOutFt - 1e-9))?.reel ?? o.reelIn;
  }

  const byId = new Map<string, ModelStructure>();
  for (const o of out) byId.set(o.id, o);
  const c0 = cables[0];
  return {
    route, helixPct: c0.helixPct, h: c0.h, sagPct: c0.sagPct, sag: c0.sag, lambdaNm: lam, ifcFt, ifcM, entranceCoilFt, bEntranceCoilFt, bIfcFt, bIfcM,
    structures: out, cables, endCableFt, totalGroundFt: g, totalFiberM, sections, nCable: cablePick.n, nCableSource: cablePick.source,
    reels, warnings, markWarp, byId,
  };
}

// ───────────────────────────── fiber <-> sheath, optical path ─────────────────────────────

function fiberAtCableIn(cables: CableSection[], ifcM: number, cab: number): number {
  const c0 = cables[0];
  if (cab <= 0) return ifcM + cab * (1 + c0.h) * FT_M;
  for (let k = 0; k < cables.length; k++) {
    const c = cables[k];
    if (cab <= c.toCableFt || k === cables.length - 1) return c.fromFiberM + (cab - c.fromCableFt) * (1 + c.h) * FT_M;
  }
  return ifcM;
}

/** The cable section holding A-referenced sheath feet `cab` (the first below 0, the last past the end). */
export function cableSectionAt(m: CableModel, cab: number): CableSection {
  for (const c of m.cables) if (cab <= c.toCableFt + 1e-9) return c;
  return m.cables[m.cables.length - 1];
}

/** A-referenced fiber meters at A-referenced sheath feet (IFC below 0; past the B entrance splice extrapolated with the last cable's helix). */
export function fiberAtCable(m: CableModel, cab: number): number {
  return fiberAtCableIn(m.cables, m.ifcM, cab);
}

/** Inverse of fiberAtCable over the OSP part. In the A IFC -> negative sheath; in the B IFC -> clamps to the B entrance splice; past the B FDP -> extrapolated. */
export function cableAtFiber(m: CableModel, fiberA: number): number {
  const cs = m.cables;
  const ospEnd = cs[cs.length - 1].toFiberM;
  if (fiberA <= m.ifcM) return (fiberA - m.ifcM) / FT_M / (1 + cs[0].h);
  if (fiberA <= ospEnd) {
    for (const c of cs) if (fiberA <= c.toFiberM + 1e-9) return c.fromCableFt + (fiberA - c.fromFiberM) / FT_M / (1 + c.h);
  }
  if (fiberA <= m.totalFiberM) return m.endCableFt;
  return m.endCableFt + (fiberA - m.totalFiberM) / FT_M / (1 + cs[cs.length - 1].h);
}

/** Group index section at an A-referenced fiber position. */
export function giAtFiber(m: CableModel, fiberA: number): GiSection {
  for (const s of m.sections) if (fiberA <= s.toM + 1e-9) return s;
  return m.sections[m.sections.length - 1];
}

/** Optical path (group) length from the A FDP to A-referenced fiber position x (m). Beyond the ends the end sections' index continues. */
export function oplFromA(m: CableModel, x: number): number {
  const secs = m.sections;
  if (x <= 0) return x * secs[0].n;
  let opl = 0;
  for (let k = 0; k < secs.length; k++) {
    const s = secs[k];
    const isLast = k === secs.length - 1;
    const hi = isLast ? Math.max(s.toM, x) : s.toM;
    if (x <= hi) return opl + (x - s.fromM) * s.n;
    opl += (s.toM - s.fromM) * s.n;
  }
  return opl;
}

/** Optical path from the B FDP back to fiber position (measured from B) fB. */
export function oplFromB(m: CableModel, fB: number): number {
  const T = m.totalFiberM;
  const secs = m.sections;
  if (fB <= 0) return fB * secs[secs.length - 1].n;
  let opl = 0;
  for (let k = secs.length - 1; k >= 0; k--) {
    const s = secs[k];
    const lenB = T - s.fromM;                       // from-B coordinate of this section's A-side boundary
    const isFirst = k === 0;
    const hi = isFirst ? Math.max(lenB, fB) : lenB;
    if (fB <= hi) return opl + (fB - (T - s.toM)) * s.n;
    opl += (s.toM - s.fromM) * s.n;
  }
  return opl;
}

/** Fiber meters from the shooting end's FDP for a given optical path (inverse of oplFromA / oplFromB). */
export function fiberFromOpl(m: CableModel, opl: number, dir: 'A' | 'B'): number {
  const secs = dir === 'A' ? m.sections : [...m.sections].reverse();
  if (opl <= 0) return opl / secs[0].n;
  let acc = 0;
  let f = 0;
  for (let k = 0; k < secs.length; k++) {
    const s = secs[k];
    const len = s.toM - s.fromM;
    const segOpl = len * s.n;
    if (opl <= acc + segOpl || k === secs.length - 1) return f + (opl - acc) / s.n;
    acc += segOpl;
    f += len;
  }
  return f;
}

// ───────────────────────────── reels and marks ─────────────────────────────

function buildReels(route: PlantRoute, out: ModelStructure[], endCable: number, warnings: string[]): ReelSection[] {
  const r0 = route.cable.reel;
  const reels: ReelSection[] = [];
  let cur: ReelSection = {
    reel: r0?.id || 'first reel', fromCableFt: 0, toCableFt: endCable, startAt: out[0].id, refs: [],
    declaredDir: r0?.markDir === -1 ? -1 : r0?.markDir === 1 ? 1 : null, dir: null, dirSource: 'unknown',
  };
  if (r0 && typeof r0.markStart === 'number') cur.refs.push({ cableFt: 0, mark: r0.markStart, structureId: out[0].id, kind: 'reel-start' });
  reels.push(cur);
  for (const o of out) {
    const s = o.s;
    if (typeof s.mark === 'number' && Number.isFinite(s.mark)) cur.refs.push({ cableFt: o.cableInFt, mark: s.mark, structureId: o.id, kind: 'recorded-in' });
    const newCable = o.i > 0 && o.i < out.length - 1 && !!s.splice?.cableAfter;
    if (o.i > 0 && s.splice && (s.splice.reelAfter || newCable) && o.spliceCableFt !== null) {
      cur.toCableFt = o.spliceCableFt;
      cur = {
        reel: s.splice.reelAfter ?? `${s.splice.cableAfter?.name} (from ${s.splice.id})`, fromCableFt: o.spliceCableFt, toCableFt: endCable, startAt: o.id, refs: [],
        declaredDir: s.splice.markDir === -1 ? -1 : s.splice.markDir === 1 ? 1 : null, dir: null, dirSource: 'unknown',
      };
      if (typeof s.splice.markStart === 'number') cur.refs.push({ cableFt: o.spliceCableFt, mark: s.splice.markStart, structureId: o.id, kind: 'reel-start' });
      reels.push(cur);
    }
    if (typeof s.markOut === 'number' && Number.isFinite(s.markOut)) cur.refs.push({ cableFt: o.cableOutFt, mark: s.markOut, structureId: o.id, kind: 'recorded-out' });
  }
  for (const r of reels) {
    r.refs.sort((a, b) => a.cableFt - b.cableFt);
    const first = r.refs[0];
    const lastRef = r.refs[r.refs.length - 1];
    if (r.refs.length >= 2 && lastRef.cableFt - first.cableFt > 1 && lastRef.mark !== first.mark) {
      r.dir = lastRef.mark > first.mark ? 1 : -1;
      r.dirSource = 'marks';
      if (r.declaredDir !== null && r.declaredDir !== r.dir) {
        warnings.push(`Reel ${r.reel}: the recorded marks run ${r.dir > 0 ? 'ascending' : 'descending'} but the as-built says ${r.declaredDir > 0 ? 'ascending' : 'descending'}; used the marks.`);
      }
    } else if (r.declaredDir !== null) {
      r.dir = r.declaredDir;
      r.dirSource = 'declared';
    }
  }
  return reels;
}

export function reelAt(reels: ReelSection[], cab: number): ReelSection | null {
  let hit: ReelSection | null = null;
  for (const r of reels) if (cab >= r.fromCableFt - 1e-9) hit = r;
  return hit;
}

/** Warp knots: identity outside recorded-mark brackets; inside a bracket the modeled sheath is scaled to the mark difference. */
function warpKnots(reels: ReelSection[]): Array<[number, number]> {
  const pairs: Array<[number, number, number]> = []; // [c1, c2, markLen]
  for (const r of reels) {
    if (r.dir === null) continue;
    const refs = r.refs;
    for (let k = 0; k + 1 < refs.length; k++) {
      const a = refs[k];
      const b = refs[k + 1];
      const d = b.cableFt - a.cableFt;
      const ml = (b.mark - a.mark) * r.dir;
      if (d > 1 && ml > 0) pairs.push([a.cableFt, b.cableFt, ml]);
    }
  }
  pairs.sort((p, q) => p[0] - q[0]);
  const knots: Array<[number, number]> = [[0, 0]];
  let shift = 0;
  let lastC = 0;
  for (const [c1, c2, ml] of pairs) {
    if (c1 < lastC - 1e-9) continue;
    knots.push([c1, c1 + shift]);
    shift += ml - (c2 - c1);
    knots.push([c2, c2 + shift]);
    lastC = c2;
  }
  return knots;
}

/** Piecewise-linear warp through the knots; slope 1 (a constant shift) past the last knot. */
function applyWarp(knots: Array<[number, number]>, c: number): number {
  if (c <= knots[0][0]) return c;
  for (let k = 0; k + 1 < knots.length; k++) {
    const [a0, a1] = knots[k];
    const [b0, b1] = knots[k + 1];
    if (c <= b0) return b0 === a0 ? b1 : a1 + ((c - a0) * (b1 - a1)) / (b0 - a0);
  }
  const [l0, l1] = knots[knots.length - 1];
  return c + (l1 - l0);
}

// ───────────────────────────── walking the structures ─────────────────────────────

export interface WalkHit {
  kind: 'before-fdp' | 'inside-a' | 'structure' | 'span' | 'inside-b' | 'past-end';
  structure: ModelStructure;         // span: spanFrom; structure: the structure; inside-a: first; inside-b / past-end: last
  next: ModelStructure | null;       // span: spanTo
  part: PartName | 'ifc' | 'fdp' | 'splice' | 'patch' | null;
  offsetFt: number;                  // span: ground ft past spanFrom; structure: sheath ft into the structure's stored cable
  groundFt: number;
  intoPartFt: number;                // sheath ft into the named part
}

/** Where A-referenced sheath feet `cab` falls (fiberA decides IFC / FDP cases at the ends). */
export function walk(m: CableModel, cab: number, fiberA: number): WalkHit {
  const S = m.structures;
  const first = S[0];
  const last = S[S.length - 1];
  if (fiberA < 0) return { kind: 'before-fdp', structure: first, next: null, part: 'fdp', offsetFt: 0, groundFt: 0, intoPartFt: 0 };
  if (fiberA <= m.ifcM && m.ifcM > 0) return { kind: 'inside-a', structure: first, next: null, part: 'ifc', offsetFt: 0, groundFt: 0, intoPartFt: fiberA / FT_M };
  if (fiberA > m.totalFiberM + 1e-9) {
    return { kind: 'past-end', structure: last, next: null, part: null, offsetFt: cab - m.endCableFt, groundFt: m.totalGroundFt, intoPartFt: 0 };
  }
  if (cab > last.cableOutFt + 1e-9) {
    const into = cab - last.cableOutFt;
    const part = m.bEntranceCoilFt > 0 && into <= m.bEntranceCoilFt + 1e-9 ? 'b-entrance-coil' : 'ifc';
    return { kind: 'inside-b', structure: last, next: null, part, offsetFt: 0, groundFt: m.totalGroundFt, intoPartFt: part === 'ifc' ? (fiberA - fiberAtCable(m, m.endCableFt)) / FT_M : into };
  }
  // binary search the last structure with cableInFt <= cab
  let lo = 0;
  let hi = S.length - 1;
  if (cab < S[0].cableInFt) hi = 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (S[mid].cableInFt <= cab + 1e-9) lo = mid;
    else hi = mid - 1;
  }
  const o = S[lo];
  if (cab <= o.cableOutFt + 1e-9 && o.cableOutFt - o.cableInFt > 1e-9) {
    let part: WalkHit['part'] = null;
    let intoPart = 0;
    for (const p of o.parts) {
      if (cab >= p.from - 1e-9 && cab <= p.to + 1e-9) {
        part = p.part;
        intoPart = cab - p.from;
        break;
      }
    }
    if (o.i === 0 && part === 'entrance-coil') {
      return { kind: 'inside-a', structure: o, next: null, part, offsetFt: cab - o.cableInFt, groundFt: 0, intoPartFt: intoPart };
    }
    if (o.i === S.length - 1 && part === 'b-entrance-coil') {
      return { kind: 'inside-b', structure: o, next: null, part, offsetFt: cab - o.cableInFt, groundFt: o.groundFt, intoPartFt: intoPart };
    }
    return { kind: 'structure', structure: o, next: null, part, offsetFt: cab - o.cableInFt, groundFt: o.groundFt, intoPartFt: intoPart };
  }
  const n = S[lo + 1];
  if (!n) {
    return { kind: 'inside-b', structure: o, next: null, part: 'ifc', offsetFt: 0, groundFt: m.totalGroundFt, intoPartFt: 0 };
  }
  const spanCab = n.cableInFt - o.cableOutFt;
  const frac = spanCab > 1e-9 ? Math.max(0, Math.min(1, (cab - o.cableOutFt) / spanCab)) : 0;
  const off = frac * n.spanFt;
  return { kind: 'span', structure: o, next: n, part: null, offsetFt: off, groundFt: o.groundFt + off, intoPartFt: 0 };
}

/** Ground feet at A-referenced sheath ft (monotone; structures are flat, spans linear). */
export function groundAtCable(m: CableModel, cab: number): number {
  if (cab <= 0) return 0;
  if (cab >= m.structures[m.structures.length - 1].cableOutFt) return m.totalGroundFt;
  return walk(m, cab, fiberAtCable(m, cab)).groundFt;
}

/** Sheath feet (A-referenced) at a ground position in a span; at a structure returns its known point. */
export function cableAtGround(m: CableModel, groundFt: number): number {
  const S = m.structures;
  if (groundFt <= 0) return S[0].pointCableFt;
  for (let k = 1; k < S.length; k++) {
    const o = S[k - 1];
    const n = S[k];
    if (groundFt < n.groundFt - 1e-9) {
      if (groundFt <= o.groundFt + 1e-9) return o.pointCableFt;
      const f = n.spanFt > 0 ? (groundFt - o.groundFt) / n.spanFt : 0;
      return o.cableOutFt + f * (n.cableInFt - o.cableOutFt);
    }
    if (Math.abs(groundFt - n.groundFt) <= 1e-9) return n.pointCableFt;
  }
  return S[S.length - 1].pointCableFt;
}

/** Sheath breakdown between two A-referenced sheath positions (for the worked math). */
export interface SheathBreakdown { groundFt: number; aerialGroundFt: number; sagFt: number; slackFt: number; riserFt: number; coilFt: number; slackAt: number; spliceCases: number; spans: number; total: number }

export function sheathBreakdown(m: CableModel, c1: number, c2: number): SheathBreakdown {
  const a = Math.min(c1, c2);
  const b = Math.max(c1, c2);
  const r: SheathBreakdown = { groundFt: 0, aerialGroundFt: 0, sagFt: 0, slackFt: 0, riserFt: 0, coilFt: 0, slackAt: 0, spliceCases: 0, spans: 0, total: b - a };
  const S = m.structures;
  const ov = (x: number, y: number) => Math.max(0, Math.min(b, y) - Math.max(a, x));
  for (let k = 0; k < S.length; k++) {
    const o = S[k];
    if (k > 0) {
      const p = S[k - 1];
      const inSpan = ov(p.cableOutFt, o.cableInFt);
      if (inSpan > 0) {
        const f = o.cableInFt - p.cableOutFt > 0 ? inSpan / (o.cableInFt - p.cableOutFt) : 0;
        const gnd = f * o.spanFt;
        r.groundFt += gnd;
        if (o.spanType === 'aerial') r.aerialGroundFt += gnd;
        r.sagFt += inSpan - gnd;
        if (f > 0.999) r.spans++;
      }
    }
    for (const p of o.parts) {
      const x = ov(p.from, p.to);
      if (x <= 0) continue;
      if (p.part === 'slack') {
        r.slackFt += x;
        r.slackAt++;
      } else if (p.part === 'riser') r.riserFt += x;
      else r.coilFt += x;
    }
    if (o.i > 0 && o.spliceCableFt !== null && o.spliceCableFt > a && o.spliceCableFt < b) r.spliceCases++;
  }
  return r;
}

/** Summary helpers shared by the providers. */
export function routeLengthFt(route: PlantRoute): number {
  let g = 0;
  for (let i = 1; i < route.structures.length; i++) g += nz(route.structures[i].spanFt);
  return round(g, 1);
}
