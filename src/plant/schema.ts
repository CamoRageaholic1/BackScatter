/**
 * PlantRoute schema (zod) and route validation with field-language error messages.
 * Owner: locate agent.
 *
 * validateRoute(x) throws RouteValidationError (errors listed, one per line) or returns the route.
 * checkRoute(x) returns { ok, route, errors, warnings } without throwing.
 * Unknown keys are kept (loose objects) so optional contract additions survive a round trip.
 */
import { z } from 'zod';
import type { PlantRoute } from '../contract.js';
import { buildCableModel, DEFAULT_MARK_TOL_PCT } from './model.js';
import { fiberClassOf, fmt, MISMATCH_PREFIX, nominalLambda, wavelengthClass, wavelengthPair } from './fiber.js';

const finite = z.number().refine(Number.isFinite, 'must be a finite number');
const nonNeg = finite.refine((v) => v >= 0, 'must be 0 or more');
const giTable = z.record(z.string().regex(/^\d{3,4}$/, 'wavelength keys are nm, e.g. "1550"'), finite.refine((v) => v >= 1.4 && v <= 1.55, 'group index must be between 1.40 and 1.55'));

export const StructureKindSchema = z.enum(['hut', 'pole', 'handhole', 'manhole', 'vault', 'cabinet', 'pedestal', 'building', 'other']);

export const CableSpecSchema = z.looseObject({
  name: z.string().min(1),
  fiberType: z.string().min(1),
  count: z.number().int().positive().optional(),
  helixFactorPct: finite.refine((v) => v >= 0 && v <= 5, 'helixFactorPct must be 0 to 5 (percent; 1.0 to 2.0 is typical for stranded loose tube)'),
  helixTolPct: finite.refine((v) => v >= 0 && v <= 2, 'helixTolPct must be 0 to 2 percent points').optional(),
  sagPct: finite.refine((v) => v >= 0 && v <= 5, 'sagPct must be 0 to 5 percent of span').optional(),
  groupIndex: giTable.optional(),
  spec: z.string().optional(),
});

export const SpliceSchema = z.looseObject({
  id: z.string().min(1),
  coilFt: nonNeg.optional(),                        // deprecated alias of coilFtEachSide
  coilFtEachSide: nonNeg.optional(),
  coilFtTotal: nonNeg.optional(),
  cableAfter: CableSpecSchema.optional(),
  reelAfter: z.string().min(1).optional(),
  markStart: nonNeg.optional(),
  markDir: z.union([z.literal(1), z.literal(-1)]).optional(),
  fiberTypeAfter: z.string().min(1).optional(),
  note: z.string().optional(),
  groupIndexAfter: giTable.optional(),
});

export const RouteStructureSchema = z.looseObject({
  id: z.string().min(1, 'structure id is empty'),
  kind: StructureKindSchema,
  label: z.string().optional(),
  spanFt: nonNeg,
  spanType: z.enum(['aerial', 'ug']).optional(),
  spanCableFt: nonNeg.optional(),
  riserFt: nonNeg.optional(),
  slackFt: nonNeg.optional(),
  splice: SpliceSchema.optional(),
  patch: z.boolean().optional(),
  mark: nonNeg.nullable().optional(),
  markOut: nonNeg.nullable().optional(),
  lat: finite.refine((v) => v >= -90 && v <= 90, 'lat must be -90 to 90').optional(),
  lon: finite.refine((v) => v >= -180 && v <= 180, 'lon must be -180 to 180').optional(),
  x: finite.optional(),
  y: finite.optional(),
  note: z.string().optional(),
  source: z.looseObject({ provider: z.string(), id: z.string() }).optional(),
});

export const PlantRouteSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.enum(['file', 'backscatter', 'vetro']),
  sourceIds: z.record(z.string(), z.string()).optional(),
  cable: z.looseObject({
    name: z.string().min(1),
    fiberType: z.string().min(1),
    count: z.number().int().positive().optional(),
    helixFactorPct: finite.refine((v) => v >= 0 && v <= 5, 'helixFactorPct must be 0 to 5 (percent; 1.0 to 2.0 is typical for stranded loose tube)'),
    helixTolPct: finite.refine((v) => v >= 0 && v <= 2, 'helixTolPct must be 0 to 2 percent points').optional(),
    sagPct: finite.refine((v) => v >= 0 && v <= 5, 'sagPct must be 0 to 5 percent of span').optional(),
    sagTolPct: finite.refine((v) => v >= 0 && v <= 5, 'sagTolPct must be 0 to 5').optional(),
    markTolPct: finite.refine((v) => v >= 0 && v <= 5, 'markTolPct must be 0 to 5').optional(),
    groupIndex: giTable.optional(),
    spec: z.string().optional(),
    reel: z.looseObject({ id: z.string().min(1), markStart: nonNeg.optional(), markDir: z.union([z.literal(1), z.literal(-1)]).optional() }).optional(),
  }),
  insidePlant: z.looseObject({
    ifcFt: nonNeg,
    entranceCoilFt: nonNeg.optional(),
    groupIndex: giTable.optional(),
    bIfcFt: nonNeg.optional(),
    bEntranceCoilFt: nonNeg.optional(),
  }),
  structures: z.array(RouteStructureSchema).min(2, 'a route needs at least two structures (the A end and one more)'),
  aEnd: z.looseObject({ id: z.string().min(1), name: z.string().min(1) }),
  bEnd: z.looseObject({ id: z.string().min(1), name: z.string().min(1) }),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export class RouteValidationError extends Error {
  readonly errors: string[];
  readonly warnings: string[];
  constructor(what: string, errors: string[], warnings: string[] = []) {
    super(`${what} is not a valid route:\n- ${errors.join('\n- ')}`);
    this.name = 'RouteValidationError';
    this.errors = errors;
    this.warnings = warnings;
  }
}

export interface RouteCheck { ok: boolean; route: PlantRoute | null; errors: string[]; warnings: string[] }

function issuePath(p: ReadonlyArray<PropertyKey>, x: unknown): string {
  let out = '';
  let cur: unknown = x;
  for (const k of p) {
    if (typeof k === 'number') {
      const id = cur && typeof cur === 'object' && Array.isArray(cur) ? (cur[k] as { id?: unknown })?.id : undefined;
      out += `[${k}${typeof id === 'string' ? ` ${id}` : ''}]`;
    } else out += (out ? '.' : '') + String(k);
    cur = cur && typeof cur === 'object' ? (cur as Record<PropertyKey, unknown>)[k] : undefined;
  }
  return out || '(route)';
}

const LOOSE_TUBE = /loose\s*-?\s*tube|stranded|\bSZ\b/i;

/** Validate without throwing. Errors make the route unusable; warnings are things a manager should look at. */
export function checkRoute(x: unknown): RouteCheck {
  const parsed = PlantRouteSchema.safeParse(x);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((i) => `${issuePath(i.path, x)}: ${i.message}`);
    return { ok: false, route: null, errors, warnings: [] };
  }
  const r = parsed.data as unknown as PlantRoute;
  const errors: string[] = [];
  const warnings: string[] = [];
  const S = r.structures;

  // ordering and ends
  if (S[0].spanFt !== 0) errors.push(`structures[0] ${S[0].id}: spanFt must be 0 for the A-end origin (got ${S[0].spanFt}); structures are ordered from the A end.`);
  if (r.aEnd.id !== S[0].id) errors.push(`aEnd.id "${r.aEnd.id}" is not the first structure ("${S[0].id}"); structures must be ordered from the A end.`);
  if (r.bEnd.id !== S[S.length - 1].id) errors.push(`bEnd.id "${r.bEnd.id}" is not the last structure ("${S[S.length - 1].id}"); structures must be ordered A to B.`);

  // unique ids
  const seen = new Map<string, number>();
  const spliceIds = new Map<string, string>();
  S.forEach((s, i) => {
    if (seen.has(s.id)) errors.push(`structures[${i}]: id "${s.id}" is used twice (also structures[${seen.get(s.id)}]).`);
    else seen.set(s.id, i);
    if (s.splice) {
      if (spliceIds.has(s.splice.id)) errors.push(`structures[${i}] ${s.id}: splice id "${s.splice.id}" is also used at ${spliceIds.get(s.splice.id)}.`);
      else spliceIds.set(s.splice.id, s.id);
    }
  });

  // spans
  let zero = 0;
  for (let i = 1; i < S.length; i++) {
    const s = S[i];
    if (s.spanFt === 0 && !(s.spanCableFt && s.spanCableFt > 0)) zero++;
    if (s.spanFt > 5000) warnings.push(`${s.id}: span of ${fmt(s.spanFt)} ft arriving; check for a missing structure or a units mix-up (meters?).`);
    if (s.spanCableFt !== undefined && s.spanFt > 0 && (s.spanCableFt < s.spanFt * 0.98 || s.spanCableFt > s.spanFt * 1.1)) {
      warnings.push(`${s.id}: recorded span sheath ${fmt(s.spanCableFt, 1)} ft vs ground span ${fmt(s.spanFt, 1)} ft is outside -2% / +10%; check the numbers.`);
    }
    if (s.lat !== undefined && s.lon === undefined) errors.push(`${s.id}: lat without lon.`);
    if (s.lon !== undefined && s.lat === undefined) errors.push(`${s.id}: lon without lat.`);
  }
  if (zero) warnings.push(`${zero} span${zero > 1 ? 's are' : ' is'} 0 ft long (two structures at the same spot?).`);

  // helix, sag
  const hx = r.cable.helixFactorPct;
  if (hx < 0.8 && LOOSE_TUBE.test(`${r.cable.name} ${r.cable.spec ?? ''}`)) {
    warnings.push(`Helix factor ${hx}% is low for stranded loose tube (typically 1.0 to 2.0%). An as-built with 0% (no helix entered) puts every break short of where it is; get the number from the cable data sheet.`);
  }
  if ((r.cable.sagPct ?? 0) > 2) warnings.push(`Sag allowance ${r.cable.sagPct}% is unusually large (lashed aerial is typically 0.1 to 0.5%).`);

  // splices, reels, fiber types
  const reelsUsed = new Map<string, { at: string; lastMark: number | null; dir: 1 | -1 | null }>();
  if (r.cable.reel) reelsUsed.set(r.cable.reel.id, { at: S[0].id, lastMark: r.cable.reel.markStart ?? null, dir: r.cable.reel.markDir ?? null });
  for (let i = 1; i < S.length; i++) {
    const sp = S[i].splice;
    if (!sp) continue;
    if (sp.markStart !== undefined && !sp.reelAfter) warnings.push(`${S[i].id}: splice ${sp.id} gives markStart but no reelAfter; markStart only applies to a new reel.`);
    if (sp.markDir !== undefined && !sp.reelAfter) warnings.push(`${S[i].id}: splice ${sp.id} gives markDir but no reelAfter.`);
    if (sp.reelAfter) {
      const prev = reelsUsed.get(sp.reelAfter);
      if (prev && prev.dir && sp.markDir && prev.dir !== sp.markDir) {
        errors.push(`${S[i].id}: reel ${sp.reelAfter} comes back after splice ${sp.id} with markDir ${sp.markDir}, but it ran ${prev.dir > 0 ? 'ascending' : 'descending'} at ${prev.at}. A reel cannot reverse.`);
      }
      reelsUsed.set(sp.reelAfter, { at: S[i].id, lastMark: sp.markStart ?? null, dir: sp.markDir ?? prev?.dir ?? null });
    }
    if (sp.groupIndexAfter && !sp.fiberTypeAfter) warnings.push(`${S[i].id}: splice ${sp.id} gives groupIndexAfter without fiberTypeAfter; name the fiber type too.`);
  }
  if (S[0].splice?.reelAfter) warnings.push(`${S[0].id}: the A-end splice is the entrance splice; put the first reel in cable.reel instead of splice.reelAfter.`);

  // splice coil footage: exactly one way of saying it
  let deprecatedCoil = 0;
  S.forEach((st, i) => {
    const sp = st.splice;
    if (!sp) return;
    const given = (['coilFt', 'coilFtEachSide', 'coilFtTotal'] as const).filter((k) => typeof sp[k] === 'number');
    if (given.length > 1) errors.push(`structures[${i}] ${st.id}: splice ${sp.id} gives ${given.join(' and ')}; give one: coilFtEachSide (stored on each side of the case) or coilFtTotal (all the coil at the closure).`);
    else if (given[0] === 'coilFt') deprecatedCoil++;
  });
  if (deprecatedCoil) warnings.push(`${deprecatedCoil} splice${deprecatedCoil > 1 ? 's use' : ' uses'} coilFt, which is deprecated and read as the coil on EACH side of the case; write coilFtEachSide or coilFtTotal.`);

  // cable sections (a splice that hands the strand to another cable)
  const cableNames = new Map<string, string>([[r.cable.name, S[0].id]]);
  S.forEach((st, i) => {
    const ca = st.splice?.cableAfter;
    if (!ca) return;
    if (i === 0) errors.push(`structures[0] ${st.id}: cableAfter on the entrance splice; the first cable is route.cable.`);
    if (i === S.length - 1) warnings.push(`${st.id}: cableAfter at the last structure has no cable after it; ignored.`);
    if (st.splice?.fiberTypeAfter || st.splice?.groupIndexAfter) errors.push(`${st.id}: splice ${st.splice?.id} gives cableAfter and fiberTypeAfter/groupIndexAfter; put the new cable's fiber type and group index in cableAfter.`);
    if (cableNames.has(ca.name)) warnings.push(`${st.id}: cable name "${ca.name}" is also used at ${cableNames.get(ca.name)}; per-cable helix overrides go by name, so give each section its own name.`);
    cableNames.set(ca.name, st.id);
    if (ca.helixFactorPct < 0.8 && LOOSE_TUBE.test(`${ca.name} ${ca.spec ?? ''}`)) warnings.push(`${st.id}: helix factor ${ca.helixFactorPct}% for ${ca.name} is low for stranded loose tube (typically 1.0 to 2.0%).`);
    if (!st.splice?.reelAfter) warnings.push(`${st.id}: the strand enters ${ca.name} at splice ${st.splice?.id} without a reelAfter; jacket marks on it need the reel (and markStart / markDir) to be read.`);
  });

  // fiber classes: every cable the strand runs in, and its group index table, should be one class
  // (multimode OM1..OM5 / 50/125 / 62.5/125, or singlemode); a strand does not go from one to the other
  const fibers: Array<{ at: string; type: string; spec?: string; gi?: Partial<Record<number, number>> }> = [{ at: 'cable', type: r.cable.fiberType, spec: r.cable.spec, gi: r.cable.groupIndex }];
  S.forEach((st) => {
    const sp = st.splice;
    if (sp?.cableAfter) fibers.push({ at: `${st.id} cableAfter`, type: sp.cableAfter.fiberType, spec: sp.cableAfter.spec, gi: sp.cableAfter.groupIndex });
    else if (sp?.fiberTypeAfter) fibers.push({ at: `${st.id} fiberTypeAfter`, type: sp.fiberTypeAfter, gi: sp.groupIndexAfter });
  });
  const classes = fibers.map((f) => ({ ...f, cls: fiberClassOf(f.type, f.spec) }));
  const mm = classes.filter((f) => f.cls === 'multimode');
  const sm = classes.filter((f) => f.cls === 'singlemode');
  if (mm.length && sm.length) {
    warnings.push(`The strand runs in multimode (${mm.map((f) => `${f.at} ${f.type}`).join(', ')}) and singlemode fiber (${sm.map((f) => `${f.at} ${f.type}`).join(', ')}); a strand is one or the other. Check the fiber types on the as-built.`);
  }
  for (const f of classes) {
    // (a provider can default the type, e.g. to G652D, while the spec text it kept says OM4)
    const byType = fiberClassOf(f.type);
    const bySpec = f.spec ? fiberClassOf(null, f.spec) : null;
    if (byType && bySpec && byType !== bySpec) warnings.push(`${f.at}: fiberType ${f.type} is ${byType} fiber, but its spec text reads as ${bySpec}; the group index and the wavelength checks follow fiberType. Check which is right.`);
    const keys = Object.keys(f.gi ?? {}).map(Number).filter(Number.isFinite);
    if (!f.cls || !keys.length) continue;
    if (!keys.some((k) => wavelengthClass(k) === f.cls)) {
      warnings.push(`${f.at}: the group index table gives ${keys.join(' / ')} nm only, but ${f.type} is ${f.cls} fiber, shot at ${wavelengthPair(f.cls)} nm; add the data sheet values at those wavelengths.`);
    }
  }

  // marks against the modeled footage
  if (!errors.length) {
    try {
      // (at a wavelength of the cable's own class: 1300 nm multimode, 1550 nm singlemode; marks do not depend on it)
      const m = buildCableModel(r, { lambdaNm: nominalLambda(fiberClassOf(r.cable.fiberType, r.cable.spec)) });
      const tol = (r.cable.markTolPct ?? DEFAULT_MARK_TOL_PCT) / 100;
      for (const reel of m.reels) {
        for (let k = 0; k + 1 < reel.refs.length; k++) {
          const a = reel.refs[k];
          const b = reel.refs[k + 1];
          const d = b.cableFt - a.cableFt;
          if (d < 1) continue;
          const dm = b.mark - a.mark;
          if (reel.dir !== null && Math.sign(dm) !== reel.dir && dm !== 0) {
            warnings.push(`Reel ${reel.reel}: jacket mark goes ${a.mark} at ${a.structureId} to ${b.mark} at ${b.structureId}, against the reel direction.`);
            continue;
          }
          const diff = Math.abs(Math.abs(dm) - d);
          if (diff > tol * d + 3) {
            warnings.push(`Reel ${reel.reel}: marks ${a.mark} (${a.structureId}) to ${b.mark} (${b.structureId}) say ${fmt(Math.abs(dm))} ft of sheath; the spans, sag and slack say ${fmt(d)} ft (${fmt((100 * diff) / d, 1)}% apart). Check the as-built.`);
          }
        }
        if (reel.dirSource === 'unknown' && reel.refs.length) warnings.push(`Reel ${reel.reel}: mark direction unknown (one mark and no markDir); expected marks on it will not be given.`);
      }
      for (const w of m.warnings) if (!/group index/i.test(w) && !w.startsWith(MISMATCH_PREFIX)) warnings.push(w);
    } catch (e) {
      errors.push(`model: ${(e as Error).message}`);
    }
  }
  return { ok: errors.length === 0, route: errors.length ? null : r, errors, warnings };
}

/** Validate a route, throwing RouteValidationError with every problem listed. */
export function validateRoute(x: unknown, what = 'Route'): PlantRoute {
  const c = checkRoute(x);
  if (!c.ok || !c.route) {
    const id = x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string' ? ` ${(x as { id: string }).id}` : '';
    throw new RouteValidationError(what + id, c.errors, c.warnings);
  }
  return c.route;
}
