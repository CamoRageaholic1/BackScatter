/**
 * bsx geojson inspect <file.geojson>
 * bsx geojson import <file.geojson> --mapping <map.json> [--out <dir or file.route.json>] [--json]
 *
 * The bridge for exports: a GIS export (for example a VETRO FiberMap GeoJSON export) becomes a
 * validated PlantRoute file that the file provider serves. `inspect` lists what the export actually
 * contains so the mapping can be written against real field names. No field names are assumed.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { importGeoJSON } from './plant/providers/file.js';
import { checkRoute } from './plant/schema.js';
import { cleanText } from './tools/sanitize.js';

const MAX_BYTES = 200 * 1024 * 1024;

interface FieldStat { types: Set<string>; count: number; samples: Set<string>; distinct: Map<string, number> }

function readJson(path: string, what: string): unknown {
  const st = statSync(path);
  if (st.size > MAX_BYTES) throw new Error(`${what} is ${Math.round(st.size / 1048576)} MB; the limit is ${MAX_BYTES / 1048576} MB.`);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${what} is not valid JSON: ${(err as Error).message}`);
  }
}

export interface InspectReport {
  file: string;
  features: number;
  geometry: Record<string, number>;
  fields: Array<{ name: string; types: string[]; present: number; samples: string[]; values?: Array<[string, number]> }>;
  hints: string[];
}

export function inspectGeoJSON(fc: unknown, file = 'input'): InspectReport {
  if (!fc || typeof fc !== 'object' || (fc as { type?: string }).type !== 'FeatureCollection' || !Array.isArray((fc as { features?: unknown }).features)) {
    throw new Error('Expected a GeoJSON FeatureCollection.');
  }
  const feats = (fc as { features: Array<{ geometry?: { type?: string } | null; properties?: Record<string, unknown> | null }> }).features;
  const geometry: Record<string, number> = {};
  const fields = new Map<string, FieldStat>();
  for (const f of feats) {
    const g = (f.geometry && f.geometry.type) || 'none';
    geometry[g] = (geometry[g] || 0) + 1;
    for (const [k, v] of Object.entries(f.properties || {})) {
      let s = fields.get(k);
      if (!s) { s = { types: new Set(), count: 0, samples: new Set(), distinct: new Map() }; fields.set(k, s); }
      if (v === null || v === undefined || v === '') { s.types.add('empty'); continue; }
      s.count++;
      s.types.add(Array.isArray(v) ? 'array' : typeof v);
      const txt = cleanText(typeof v === 'object' ? JSON.stringify(v) : String(v), 60);
      if (s.samples.size < 4) s.samples.add(txt);
      if (s.distinct.size <= 40) s.distinct.set(txt, (s.distinct.get(txt) || 0) + 1);
    }
  }
  const out: InspectReport['fields'] = [];
  for (const [name, s] of [...fields.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const low = s.distinct.size > 0 && s.distinct.size <= 12 && s.count > s.distinct.size;
    out.push({
      name: cleanText(name, 80), types: [...s.types].sort(), present: s.count, samples: [...s.samples],
      values: low ? [...s.distinct.entries()].sort((a, b) => b[1] - a[1]) : undefined,
    });
  }
  const hints: string[] = [];
  const names = out.map((f) => f.name);
  const like = (re: RegExp) => names.filter((n) => re.test(n));
  if (!geometry.Point) hints.push('No Point features: structures (poles, handholes, closures) need point geometry, or a separate structures export.');
  if (!geometry.LineString && !geometry.MultiLineString) hints.push('No cable line: order structures with a sequence field in the mapping (structures.sequence).');
  const cands: Array<[string, RegExp]> = [
    ['structure id', /name|id|tag|number|label/i], ['structure type', /type|kind|class|layer|category/i],
    ['span length', /span|length|len|dist|footage/i], ['slack', /slack|coil|loop|storage/i], ['riser', /riser|vert|drop/i],
    ['jacket mark', /mark|seq.*ft|foot|ftg|sequential/i], ['splice closure', /closure|splice|case|enclosure/i],
    ['placement', /place|aerial|underground|ug|method/i],
  ];
  const slackRe = /slack|coil|loop|storage/i;
  for (const [what, re] of cands) {
    const m = like(re).filter((n) => what === 'slack' || !slackRe.test(n));
    if (m.length) hints.push(`Possible ${what} field${m.length > 1 ? 's' : ''}: ${m.slice(0, 6).join(', ')}.`);
  }
  hints.push('Coordinates must be WGS84 lon/lat (EPSG:4326). State Plane exports must be reprojected first.');
  return { file: cleanText(file, 200), features: feats.length, geometry, fields: out, hints };
}

export function formatInspect(r: InspectReport): string {
  const lines = [`${r.file}: ${r.features} features (${Object.entries(r.geometry).map(([k, v]) => `${v} ${k}`).join(', ')})`, '', 'Fields:'];
  for (const f of r.fields) {
    lines.push(`  ${f.name}  [${f.types.join('/')}]  in ${f.present} features  e.g. ${f.samples.map((s) => JSON.stringify(s)).join(', ')}`);
    if (f.values) lines.push(`      values: ${f.values.map(([v, n]) => `${v} (${n})`).join(', ')}`);
  }
  lines.push('', 'Hints:', ...r.hints.map((h) => '  - ' + h));
  lines.push('', 'Next: write a mapping (see examples/geojson/fictional-mapping.json and docs/vetro-adapter.md), then');
  lines.push('  bsx geojson import <file.geojson> --mapping <map.json> --out <ROUTES_DIR>');
  return lines.join('\n');
}

export interface ImportOutcome { route: ReturnType<typeof importGeoJSON>; warnings: string[]; outFile: string | null }

export function importToFile(geojsonPath: string, mappingPath: string, out?: string): ImportOutcome {
  return importJsonToFile(readJson(geojsonPath, basename(geojsonPath)), readJson(mappingPath, basename(mappingPath)), out);
}

/** The same, from JSON already in memory (e.g. read from Google Drive). */
export function importJsonToFile(fc: unknown, mapping: unknown, out?: string): ImportOutcome {
  const route = importGeoJSON(fc, mapping);
  const check = checkRoute(route);
  if (!check.ok) throw new Error('The imported route does not validate:\n  - ' + check.errors.join('\n  - '));
  const warnings = [...((route.meta?.importWarnings as string[] | undefined) ?? []), ...check.warnings];
  let outFile: string | null = null;
  if (out) {
    const safeName = route.id.replace(/^file:/, '').replace(/[^A-Za-z0-9_.-]+/g, '-');
    outFile = out.endsWith('.route.json') ? out : join(out, `${safeName}.route.json`);
    const dir = dirname(outFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const { id: _id, ...rest } = route;
    writeFileSync(outFile, JSON.stringify({ id: route.id.replace(/^file:/, ''), ...rest }, null, 2) + '\n');
  }
  return { route, warnings, outFile };
}
