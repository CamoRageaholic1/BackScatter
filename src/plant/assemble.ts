/**
 * Turn an unordered set of structure records (from GeoJSON or a GIS API) into an ordered, A-to-B
 * structure list with spans. Owner: locate agent.
 *
 * Ordering: by a sequence value when the data has one, else by projecting every structure onto the
 * cable line and sorting by chainage, else the order given. Spans: the recorded span when present,
 * else the chainage difference along the cable line, else the great-circle distance between the
 * structures (warned: straight-line spans run short on curves).
 */
import type { RouteStructure, StructureKind } from '../contract.js';
import { haversineFt, polyline, project, type Polyline } from './geo.js';
import { fmt } from './fiber.js';

export interface StructureRecord {
  id: string;
  kind: StructureKind;
  label?: string;
  lat?: number;
  lon?: number;
  sequence?: number;
  spanFt?: number;
  spanType?: 'aerial' | 'ug';
  spanCableFt?: number;
  riserFt?: number;
  slackFt?: number;
  mark?: number;
  markOut?: number;
  patch?: boolean;
  note?: string;
  splice?: RouteStructure['splice'];
  source?: { provider: string; id: string };
}

export interface AssembleOptions {
  order?: 'sequence' | 'geometry' | 'given';
  line?: Array<[number, number]> | null;
  maxOffsetFt?: number;             // structures farther than this from the cable line are an error (default 300)
  aEndId?: string;                  // which structure is the A end (default: lowest sequence / line start / first given)
  spanRef?: 'arriving' | 'leaving'; // what a recorded span means (default arriving: span from the previous structure)
}

export class AssembleError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Cannot order the structures along the cable:\n- ${errors.join('\n- ')}`);
    this.name = 'AssembleError';
    this.errors = errors;
  }
}

export function assembleStructures(recs: StructureRecord[], opts: AssembleOptions): { structures: RouteStructure[]; warnings: string[]; orderedBy: string } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (recs.length < 2) throw new AssembleError([`need at least two structures, got ${recs.length}`]);
  const ids = new Set<string>();
  for (const r of recs) {
    if (ids.has(r.id)) errors.push(`structure id "${r.id}" appears twice`);
    ids.add(r.id);
  }
  const line: Polyline | null = opts.line && opts.line.length >= 2 ? polyline(opts.line) : null;
  const order = opts.order ?? (recs.every((r) => typeof r.sequence === 'number') ? 'sequence' : line ? 'geometry' : 'given');
  const chain = new Map<string, number>();
  if (line) {
    const maxOff = opts.maxOffsetFt ?? 300;
    for (const r of recs) {
      if (typeof r.lat !== 'number' || typeof r.lon !== 'number') {
        if (order === 'geometry') errors.push(`${r.id} has no coordinates, so it cannot be placed on the cable line`);
        continue;
      }
      const p = project(line, [r.lon, r.lat]);
      if (p.offsetFt > maxOff) errors.push(`${r.id} is ${fmt(p.offsetFt)} ft from the cable line (limit ${fmt(maxOff)} ft): wrong cable, wrong structure, or bad coordinates`);
      chain.set(r.id, p.chainageFt);
    }
  } else if (order === 'geometry') errors.push('ordering by geometry needs the cable line (a LineString)');
  let list = recs.map((r) => ({ ...r }));
  if (order === 'sequence') {
    const missing = recs.filter((r) => typeof r.sequence !== 'number').map((r) => r.id);
    if (missing.length) errors.push(`no sequence value on ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}`);
    list.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    for (let i = 1; i < list.length; i++) if (list[i].sequence === list[i - 1].sequence) errors.push(`sequence ${list[i].sequence} is used by both ${list[i - 1].id} and ${list[i].id}`);
  } else if (order === 'geometry') {
    list.sort((a, b) => (chain.get(a.id) ?? 0) - (chain.get(b.id) ?? 0));
  }
  if (errors.length) throw new AssembleError(errors);

  // recorded spans, in the data's own order: make them "arriving" (span from the previous structure)
  if (opts.spanRef === 'leaving') {
    const lv = list.map((r) => r.spanFt);
    list.forEach((r, i) => (r.spanFt = i === 0 ? undefined : lv[i - 1]));
  }
  // A end at the other end of the data's order: reverse; the span arriving at new[j] was stored on new[j-1]
  if (opts.aEndId) {
    const k = list.findIndex((r) => r.id === opts.aEndId);
    if (k < 0) throw new AssembleError([`A-end structure "${opts.aEndId}" is not in the data`]);
    if (k === list.length - 1) {
      const arr = list.map((r) => r.spanFt);
      const n = list.length;
      list.reverse();
      list.forEach((r, j) => (r.spanFt = j === 0 ? undefined : arr[n - j]));
    } else if (k !== 0) {
      throw new AssembleError([`A-end structure "${opts.aEndId}" is in the middle of the ordered route (position ${k + 1} of ${list.length}); a route runs end to end`]);
    }
  }

  let computed = 0;
  let straight = 0;
  const out: RouteStructure[] = list.map((r, i) => {
    let span = 0;
    if (i > 0) {
      const prev = list[i - 1];
      const c0 = chain.get(prev.id);
      const c1 = chain.get(r.id);
      const geomSpan = c0 !== undefined && c1 !== undefined ? Math.abs(c1 - c0)
        : typeof prev.lat === 'number' && typeof prev.lon === 'number' && typeof r.lat === 'number' && typeof r.lon === 'number' ? haversineFt([prev.lon, prev.lat], [r.lon, r.lat]) : undefined;
      if (typeof r.spanFt === 'number' && Number.isFinite(r.spanFt)) {
        span = r.spanFt;
        if (geomSpan !== undefined && geomSpan > 50 && Math.abs(geomSpan - span) > 0.1 * geomSpan + 20) {
          warnings.push(`${prev.id} to ${r.id}: recorded span ${fmt(span)} ft, the map says ${fmt(geomSpan)} ft; check the record (units?)`);
        }
      } else if (geomSpan !== undefined) {
        span = Math.round(geomSpan * 10) / 10;
        computed++;
        if (c0 === undefined || c1 === undefined) straight++;
      } else {
        throw new AssembleError([`${prev.id} to ${r.id}: no recorded span and no coordinates to compute one`]);
      }
    }
    const st: RouteStructure = { id: r.id, kind: r.kind, spanFt: span };
    if (r.label) st.label = r.label;
    if (i > 0 && r.spanType) st.spanType = r.spanType;
    if (i > 0 && typeof r.spanCableFt === 'number') st.spanCableFt = r.spanCableFt;
    if (r.riserFt) st.riserFt = r.riserFt;
    if (r.slackFt) st.slackFt = r.slackFt;
    if (r.splice) st.splice = r.splice;
    if (r.patch) st.patch = true;
    if (typeof r.mark === 'number') st.mark = r.mark;
    if (typeof r.markOut === 'number') st.markOut = r.markOut;
    if (typeof r.lat === 'number' && typeof r.lon === 'number') {
      st.lat = r.lat;
      st.lon = r.lon;
    }
    if (r.note) st.note = r.note;
    if (r.source) st.source = r.source;
    return st;
  });
  if (computed) warnings.push(`${computed} span${computed > 1 ? 's' : ''} computed from geometry${straight ? ` (${straight} as straight lines between structures, which run short on curves)` : ' (along the cable line)'}.`);
  return { structures: out, warnings, orderedBy: order === 'sequence' ? 'sequence values' : order === 'geometry' ? 'position along the cable line' : 'the order given' };
}
