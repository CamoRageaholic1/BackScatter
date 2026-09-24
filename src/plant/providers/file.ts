/**
 * File provider: as-built routes from a directory. Owner: locate agent.
 *
 *   ROUTES_DIR/*.route.json          one PlantRoute each (validated with the PlantRoute schema)
 *   ROUTES_DIR/<name>.geojson        a GeoJSON FeatureCollection, imported with
 *   ROUTES_DIR/<name>.mapping.json   the GeoJSON mapping next to it (see GeoJsonMappingSchema)
 *
 * Without ROUTES_DIR the provider serves the fictional example routes in examples/routes and says so.
 * Files that fail validation are skipped and listed in `status` with the reason; they never crash the
 * service. Route ids are prefixed "file:" so they cannot collide with other providers.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { PlantProvider, PlantRoute, RouteHint, RouteSummary, StructureKind } from '../../contract.js';
import { assembleStructures, type StructureRecord } from '../assemble.js';
import { lineCoords, pointCoords } from '../geo.js';
import { rankRoutes, routeMatchesQuery, summarize } from '../match.js';
import { PlantRouteSchema, StructureKindSchema, validateRoute } from '../schema.js';
import { asNumber, asString, FieldSpecSchema, resolveField, selectOne, type FieldSpec } from '../select.js';

const MAX_FILE_BYTES = 20 * 1024 * 1024;

// ───────────────────────────── GeoJSON import ─────────────────────────────

const WhereSchema = z.strictObject({
  property: z.string().min(1),                      // selector relative to properties ("$." for the feature root)
  equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
  in: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
  exists: z.boolean().optional(),
});
const WhereListSchema = z.union([WhereSchema, z.array(WhereSchema)]);

const RouteFieldsSchema = PlantRouteSchema.shape.cable;

export const GeoJsonMappingSchema = z.strictObject({
  route: z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
    cable: RouteFieldsSchema,
    insidePlant: PlantRouteSchema.shape.insidePlant.optional(),
    aEnd: z.strictObject({ name: z.string().min(1) }).optional(),
    bEnd: z.strictObject({ name: z.string().min(1) }).optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
  }),
  structures: z.strictObject({
    where: WhereListSchema.optional(),              // which Point features are structures (default: every Point)
    id: FieldSpecSchema,
    kind: FieldSpecSchema.optional(),
    kindMap: z.record(z.string(), StructureKindSchema).optional(),
    defaultKind: StructureKindSchema.optional(),
    label: FieldSpecSchema.optional(),
    sequence: FieldSpecSchema.optional(),
    spanFt: FieldSpecSchema.optional(),
    spanRef: z.enum(['arriving', 'leaving']).optional(),
    spanType: FieldSpecSchema.optional(),
    spanTypeMap: z.record(z.string(), z.enum(['aerial', 'ug'])).optional(),
    spanCableFt: FieldSpecSchema.optional(),
    riserFt: FieldSpecSchema.optional(),
    slackFt: FieldSpecSchema.optional(),
    mark: FieldSpecSchema.optional(),
    markOut: FieldSpecSchema.optional(),
    patch: FieldSpecSchema.optional(),
    note: FieldSpecSchema.optional(),
    splice: z.strictObject({
      id: FieldSpecSchema,
      coilFtEachSide: FieldSpecSchema.optional(),     // coil stored on each side of the case
      coilFtTotal: FieldSpecSchema.optional(),        // all the coil stored at the closure
      coilFt: FieldSpecSchema.optional(),             // deprecated: read as each side
      reelAfter: FieldSpecSchema.optional(),
      markStart: FieldSpecSchema.optional(),
      markDir: FieldSpecSchema.optional(),
      fiberTypeAfter: FieldSpecSchema.optional(),
      note: FieldSpecSchema.optional(),
    }).optional(),
  }),
  cable: z.strictObject({ where: WhereListSchema.optional() }).optional(),  // which LineString is the cable (default: the first)
  order: z.enum(['sequence', 'geometry', 'given']).optional(),
  aEndId: z.string().min(1).optional(),
  maxOffsetFt: z.number().positive().optional(),
  lengthUnits: z.enum(['ft', 'm']).optional(),       // units of numeric length fields that do not say (default ft)
});
export type GeoJsonMapping = z.infer<typeof GeoJsonMappingSchema>;

interface Feature { type?: string; id?: unknown; geometry?: unknown; properties?: Record<string, unknown> | null }

function passes(f: Feature, where: z.infer<typeof WhereListSchema> | undefined): boolean {
  if (!where) return true;
  const list = Array.isArray(where) ? where : [where];
  return list.every((w) => {
    const p = w.property.startsWith('$') ? w.property : `properties.${w.property}`;
    const v = selectOne(f, p);
    if (w.exists !== undefined && (v !== undefined && v !== null && v !== '') !== w.exists) return false;
    if (w.equals !== undefined && String(v).toLowerCase() !== String(w.equals).toLowerCase()) return false;
    if (w.in !== undefined && !w.in.some((x) => String(x).toLowerCase() === String(v).toLowerCase())) return false;
    return true;
  });
}

function lengthSpec(spec: FieldSpec | undefined, units: 'ft' | 'm'): FieldSpec | undefined {
  if (spec === undefined || units === 'ft') return spec;
  if (typeof spec === 'string') return { path: spec, units };
  return spec.units || spec.const !== undefined ? spec : { ...spec, units };
}

const KIND_WORDS: Array<[RegExp, StructureKind]> = [
  [/pole/i, 'pole'], [/hand\s*hole|hh\b/i, 'handhole'], [/man\s*hole|mh\b/i, 'manhole'], [/vault/i, 'vault'],
  [/cabinet|fdh|fdc|hub/i, 'cabinet'], [/ped/i, 'pedestal'], [/hut|co\b|central office|pop/i, 'hut'], [/building|bldg/i, 'building'],
];

/**
 * GeoJSON FeatureCollection -> PlantRoute. Point features are structures, a LineString (optional) is the
 * cable. Property names come from the mapping. Ordered by the sequence property when given, else by
 * projecting the points onto the LineString. Warnings are kept in route.meta.importWarnings.
 */
export function importGeoJSON(fc: unknown, mappingIn: unknown): PlantRoute {
  const mapping = GeoJsonMappingSchema.parse(mappingIn);
  if (!fc || typeof fc !== 'object' || (fc as { type?: string }).type !== 'FeatureCollection' || !Array.isArray((fc as { features?: unknown }).features)) {
    throw new Error('importGeoJSON: expected a GeoJSON FeatureCollection');
  }
  const feats = (fc as { features: Feature[] }).features;
  const ms = mapping.structures;
  const units = mapping.lengthUnits ?? 'ft';
  const L = (s: FieldSpec | undefined) => lengthSpec(s, units);
  const warnings: string[] = [];
  const recs: StructureRecord[] = [];
  let unknownKinds = 0;
  for (const f of feats) {
    const pt = pointCoords(f.geometry);
    if (!pt || !passes(f, ms.where)) continue;
    const id = asString(resolveField(f, ms.id, 'properties'));
    if (!id) {
      warnings.push('a point feature with no structure id was skipped');
      continue;
    }
    const rawKind = asString(resolveField(f, ms.kind, 'properties'));
    let kind: StructureKind | undefined;
    if (rawKind) {
      const mk = ms.kindMap && Object.entries(ms.kindMap).find(([k]) => k.toLowerCase() === rawKind.toLowerCase());
      if (mk) kind = mk[1];
      else if (StructureKindSchema.safeParse(rawKind.toLowerCase()).success) kind = rawKind.toLowerCase() as StructureKind;
      else kind = KIND_WORDS.find(([re]) => re.test(rawKind))?.[1];
      if (!kind) unknownKinds++;
    }
    const rec: StructureRecord = { id, kind: kind ?? ms.defaultKind ?? 'pole', lon: pt[0], lat: pt[1], source: { provider: 'file', id: asString(f.id) ?? id } };
    const label = asString(resolveField(f, ms.label, 'properties'));
    if (label && label !== id) rec.label = label;
    const seq = asNumber(resolveField(f, ms.sequence, 'properties'));
    if (seq !== undefined) rec.sequence = seq;
    const span = asNumber(resolveField(f, L(ms.spanFt), 'properties'));
    if (span !== undefined) rec.spanFt = span;
    const st = asString(resolveField(f, ms.spanType, 'properties'));
    if (st) {
      const mapped = ms.spanTypeMap && Object.entries(ms.spanTypeMap).find(([k]) => k.toLowerCase() === st.toLowerCase());
      const v = mapped ? mapped[1] : /aer|over|strand|lash/i.test(st) ? 'aerial' : /ug|under|bur|cond|duct|bore/i.test(st) ? 'ug' : undefined;
      if (v) rec.spanType = v;
    }
    const sc = asNumber(resolveField(f, L(ms.spanCableFt), 'properties'));
    if (sc !== undefined) rec.spanCableFt = sc;
    const riser = asNumber(resolveField(f, L(ms.riserFt), 'properties'));
    if (riser) rec.riserFt = riser;
    const slack = asNumber(resolveField(f, L(ms.slackFt), 'properties'));
    if (slack) rec.slackFt = slack;
    const mk = asNumber(resolveField(f, ms.mark, 'properties'));
    if (mk !== undefined) rec.mark = mk;
    const mo = asNumber(resolveField(f, ms.markOut, 'properties'));
    if (mo !== undefined) rec.markOut = mo;
    const pa = resolveField(f, ms.patch, 'properties');
    if (pa === true || /^(true|yes|y|1)$/i.test(String(pa ?? ''))) rec.patch = true;
    const note = asString(resolveField(f, ms.note, 'properties'));
    if (note) rec.note = note;
    if (ms.splice) {
      const sid = asString(resolveField(f, ms.splice.id, 'properties'));
      if (sid) {
        const sp: NonNullable<StructureRecord['splice']> = { id: sid };
        const each = asNumber(resolveField(f, L(ms.splice.coilFtEachSide ?? ms.splice.coilFt), 'properties'));
        const total = asNumber(resolveField(f, L(ms.splice.coilFtTotal), 'properties'));
        if (each !== undefined && total !== undefined) throw new Error(`splice ${sid} at ${id}: the mapping gives both coilFtEachSide and coilFtTotal; map one`);
        if (each !== undefined) sp.coilFtEachSide = each;
        if (total !== undefined) sp.coilFtTotal = total;
        const reel = asString(resolveField(f, ms.splice.reelAfter, 'properties'));
        if (reel) sp.reelAfter = reel;
        const msrt = asNumber(resolveField(f, ms.splice.markStart, 'properties'));
        if (msrt !== undefined) sp.markStart = msrt;
        const md = resolveField(f, ms.splice.markDir, 'properties');
        if (md !== undefined && md !== null) sp.markDir = Number(md) < 0 || /^(desc|down|-)/i.test(String(md)) ? -1 : 1;
        const fta = asString(resolveField(f, ms.splice.fiberTypeAfter, 'properties'));
        if (fta) sp.fiberTypeAfter = fta;
        const sn = asString(resolveField(f, ms.splice.note, 'properties'));
        if (sn) sp.note = sn;
        rec.splice = sp;
      }
    }
    recs.push(rec);
  }
  if (unknownKinds) warnings.push(`${unknownKinds} structure type value${unknownKinds > 1 ? 's were' : ' was'} not recognized; used ${ms.defaultKind ?? 'pole'} (add them to kindMap).`);
  let line: Array<[number, number]> | null = null;
  const lineFeats = feats.filter((f) => lineCoords(f.geometry) && passes(f, mapping.cable?.where));
  if (lineFeats.length > 1) warnings.push(`${lineFeats.length} cable lines matched; used the first. Narrow cable.where to the one cable.`);
  if (lineFeats.length) line = lineCoords(lineFeats[0].geometry);
  const asm = assembleStructures(recs, { order: mapping.order, line, maxOffsetFt: mapping.maxOffsetFt, aEndId: mapping.aEndId });
  warnings.push(...asm.warnings);
  const S = asm.structures;
  const first = S[0];
  const last = S[S.length - 1];
  const route = {
    id: mapping.route.id.startsWith('file:') ? mapping.route.id : `file:${mapping.route.id}`,
    name: mapping.route.name,
    provider: 'file' as const,
    sourceIds: { file: mapping.route.id },
    cable: mapping.route.cable,
    insidePlant: mapping.route.insidePlant ?? { ifcFt: 0 },
    structures: S,
    aEnd: { id: first.id, name: mapping.route.aEnd?.name ?? first.label ?? first.id },
    bEnd: { id: last.id, name: mapping.route.bEnd?.name ?? last.label ?? last.id },
    meta: { ...(mapping.route.meta ?? {}), importedFrom: 'geojson', orderedBy: asm.orderedBy, importWarnings: warnings },
  };
  return validateRoute(route, `GeoJSON route ${mapping.route.id}`);
}

// ───────────────────────────── the provider ─────────────────────────────

function repoRoot(): string {
  let d = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(d, 'package.json'))) return d;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return process.cwd();
}

export function defaultRoutesDir(): string {
  return join(repoRoot(), 'examples', 'routes');
}

export interface FileProviderOptions { dir?: string; env?: NodeJS.ProcessEnv }

export class FileProvider implements PlantProvider {
  readonly name = 'file';
  readonly dir: string;
  readonly usingExamples: boolean;
  private cache: { key: string; routes: PlantRoute[]; rejected: Array<{ file: string; why: string }>; warnings: Map<string, string[]> } | null = null;

  constructor(opts: FileProviderOptions = {}) {
    const env = opts.env ?? process.env;
    const d = opts.dir ?? env.ROUTES_DIR;
    this.usingExamples = !d;
    this.dir = resolve(d || defaultRoutesDir());
  }

  get ready(): boolean {
    return existsSync(this.dir) && statSync(this.dir).isDirectory();
  }

  get status(): string {
    if (!this.ready) return `ROUTES_DIR ${this.dir} does not exist; no file routes.`;
    const c = this.load();
    const rej = c.rejected.length ? `; ${c.rejected.length} file${c.rejected.length > 1 ? 's' : ''} rejected: ${c.rejected.map((r) => `${r.file} (${r.why.split('\n')[0].slice(0, 120)})`).join('; ')}` : '';
    const ex = this.usingExamples ? ' These are fictional example routes; set ROUTES_DIR to your as-built directory.' : '';
    return `${c.routes.length} route${c.routes.length === 1 ? '' : 's'} from ${this.dir}${rej}.${ex}`;
  }

  /** Rejected files with their full validation messages (for an admin view). */
  rejected(): Array<{ file: string; why: string }> {
    return this.ready ? this.load().rejected : [];
  }

  /** Validation warnings per route id. */
  routeWarnings(id: string): string[] {
    return this.ready ? this.load().warnings.get(id) ?? [] : [];
  }

  private load() {
    const names = readdirSync(this.dir).filter((n) => n.endsWith('.route.json') || n.endsWith('.geojson') || n.endsWith('.mapping.json')).sort();
    const key = names.map((n) => {
      const st = statSync(join(this.dir, n));
      return `${n}:${st.size}:${st.mtimeMs}`;
    }).join('|');
    if (this.cache && this.cache.key === key) return this.cache;
    const routes: PlantRoute[] = [];
    const rejected: Array<{ file: string; why: string }> = [];
    const warnings = new Map<string, string[]>();
    const add = (file: string, r: PlantRoute, w: string[]) => {
      if (routes.some((x) => x.id === r.id)) {
        rejected.push({ file, why: `route id ${r.id} is already used by another file` });
        return;
      }
      routes.push(r);
      warnings.set(r.id, w);
    };
    const readJson = (n: string): unknown => {
      const p = join(this.dir, n);
      if (statSync(p).size > MAX_FILE_BYTES) throw new Error(`file is over ${MAX_FILE_BYTES / 1024 / 1024} MB`);
      return JSON.parse(readFileSync(p, 'utf8'));
    };
    for (const n of names) {
      try {
        if (n.endsWith('.route.json')) {
          const raw = readJson(n) as Record<string, unknown>;
          if (raw && typeof raw === 'object') {
            const id = typeof raw.id === 'string' ? raw.id : n.replace(/\.route\.json$/, '');
            raw.id = id.startsWith('file:') ? id : `file:${id}`;
            raw.provider = 'file';
            raw.sourceIds = { ...((raw.sourceIds as Record<string, string>) ?? {}), file: n };
          }
          const r = validateRoute(raw, n);
          add(n, r, []);
        } else if (n.endsWith('.geojson')) {
          const base = n.replace(/\.geojson$/, '');
          const mp = `${base}.mapping.json`;
          if (!names.includes(mp)) {
            rejected.push({ file: n, why: `no ${mp} next to it (the mapping says which properties are which)` });
            continue;
          }
          const r = importGeoJSON(readJson(n), readJson(mp));
          add(n, r, (r.meta?.importWarnings as string[]) ?? []);
        }
      } catch (e) {
        rejected.push({ file: n, why: (e as Error).message });
      }
    }
    this.cache = { key, routes, rejected, warnings };
    return this.cache;
  }

  private all(): PlantRoute[] {
    return this.ready ? this.load().routes : [];
  }

  async listRoutes(query?: string): Promise<RouteSummary[]> {
    return this.all().filter((r) => routeMatchesQuery(r, query)).map(summarize);
  }

  async getRoute(id: string): Promise<PlantRoute> {
    const k = String(id).trim();
    const want = k.startsWith('file:') ? k : `file:${k}`;
    const r = this.all().find((x) => x.id === want);
    if (!r) throw new Error(`No file route "${id}" in ${this.dir}.`);
    return structuredClone(r);
  }

  async findRoutes(hint: RouteHint): Promise<RouteSummary[]> {
    return rankRoutes(this.all(), hint);
  }
}
