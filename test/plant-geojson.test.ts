// (d) GeoJSON import: point features for structures, a LineString for the cable, property names from a
// mapping. Ordered by a sequence property when given, else by projecting the points onto the line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultRoutesDir, FileProvider, importGeoJSON } from '../src/plant/providers/file.js';
import { validateRoute } from '../src/plant/schema.js';
import { locate } from '../src/locate/locate.js';
import { expectedDisplayM } from '../src/locate/forward.js';
import { haversineFt, polyline, project } from '../src/plant/geo.js';
import type { PlantRoute } from '../src/contract.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const example = (): PlantRoute => validateRoute(JSON.parse(readFileSync(join(defaultRoutesDir(), 'fictional-harrow-ridge-to-kettle-brook.route.json'), 'utf8')));
const KIND_TEXT: Record<string, string> = { hut: 'Central Office', pole: 'Wood Pole', handhole: 'Hand Hole', cabinet: 'FDH Cabinet' };

function toGeoJSON(r: PlantRoute, o: { seq?: boolean; spansM?: boolean; reverseLine?: boolean; shuffle?: boolean } = {}) {
  const feats: any[] = r.structures.map((s, i) => ({
    type: 'Feature',
    id: `feat-${s.id}`,
    geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    properties: {
      STRUCT_NAME: s.id, STRUCT_TYPE: KIND_TEXT[s.kind], DESCR: s.label ?? null, RISER: s.riserFt ?? null, SLACK_LEN: s.slackFt ?? null,
      SEQ: o.seq ? (i + 1) * 10 : undefined, SPAN: o.spansM ? (i === 0 ? 0 : s.spanFt * 0.3048) : undefined, PLACEMENT: i === 0 ? null : s.spanType === 'aerial' ? 'Aerial' : 'Underground',
      FOOT_IN: s.mark ?? null, FOOT_OUT: s.markOut ?? null, CLOSURE: s.splice?.id ?? null, COIL: s.splice?.coilFtEachSide ?? null, COIL_TOTAL: s.splice?.coilFtEachSide ? 2 * s.splice.coilFtEachSide : null, NEW_REEL: s.splice?.reelAfter ?? null,
      REEL_START: s.splice?.markStart ?? null, REEL_DIR: s.splice ? (s.splice.markDir === -1 ? 'descending' : 'ascending') : null, PATCH: s.patch ? 'Y' : 'N',
    },
  }));
  const coords = r.structures.map((s) => [s.lon, s.lat]);
  if (o.reverseLine) coords.reverse();
  feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { LAYER: 'Fiber Cable', CABLE: 'F12' } });
  feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[-69.9, 44.6], [-69.8, 44.7]] }, properties: { LAYER: 'Strand', CABLE: 'messenger' } });
  if (o.shuffle !== false) {
    let seed = 7;
    for (let i = feats.length - 1; i > 0; i--) {
      seed = (seed * 16807) % 2147483647;
      const j = seed % (i + 1);
      [feats[i], feats[j]] = [feats[j], feats[i]];
    }
  }
  return { type: 'FeatureCollection', features: feats };
}

function mapping(r: PlantRoute, extra: Record<string, unknown> = {}) {
  return {
    route: { id: 'harrow-geo', name: 'F12 from GeoJSON (fictional)', cable: r.cable, insidePlant: r.insidePlant, aEnd: { name: r.aEnd.name }, bEnd: { name: r.bEnd.name } },
    structures: {
      where: { property: 'STRUCT_NAME', exists: true },
      id: 'STRUCT_NAME', kind: 'STRUCT_TYPE', kindMap: { 'Central Office': 'hut', 'Wood Pole': 'pole', 'Hand Hole': 'handhole', 'FDH Cabinet': 'cabinet' },
      label: 'DESCR', riserFt: 'RISER', slackFt: 'SLACK_LEN', spanType: 'PLACEMENT', mark: 'FOOT_IN', markOut: 'FOOT_OUT', patch: 'PATCH',
      splice: { id: 'CLOSURE', coilFtEachSide: 'COIL', reelAfter: 'NEW_REEL', markStart: 'REEL_START', markDir: 'REEL_DIR' },
    },
    cable: { where: { property: 'LAYER', equals: 'Fiber Cable' } },
    ...extra,
  };
}

test('geo: haversine and projection', () => {
  const a: [number, number] = [-69.87215, 44.61842];
  const b: [number, number] = [-69.86215, 44.61842];
  const d = haversineFt(a, b);
  const alongParallel = (6371008.8 / 0.3048) * Math.cos((44.61842 * Math.PI) / 180) * ((0.01 * Math.PI) / 180);
  assert.ok(Math.abs(d - alongParallel) < 0.5, `${d} vs ${alongParallel}`); // 0.01 deg of longitude at 44.6 N, about 2,597 ft
  const line = polyline([a, b]);
  const p = project(line, [-69.86715, 44.61852]);
  assert.ok(Math.abs(p.chainageFt - d / 2) < 1);
  assert.ok(Math.abs(p.offsetFt - 36.5) < 1, String(p.offsetFt));
});

test('geojson: ordered by projecting onto the cable line; spans from the line match the as-built', () => {
  const r = example();
  const imp = importGeoJSON(toGeoJSON(r), mapping(r));
  assert.equal(imp.id, 'file:harrow-geo');
  assert.deepEqual(imp.structures.map((s) => s.id), r.structures.map((s) => s.id));
  assert.equal(imp.meta?.orderedBy, 'position along the cable line');
  imp.structures.forEach((s, i) => {
    assert.ok(Math.abs(s.spanFt - r.structures[i].spanFt) < 1.5, `${s.id}: ${s.spanFt} vs ${r.structures[i].spanFt}`);
    assert.equal(s.kind, r.structures[i].kind);
    assert.equal(s.slackFt, r.structures[i].slackFt);
    assert.equal(s.mark, r.structures[i].mark);
    if (i > 0) assert.equal(s.spanType, r.structures[i].spanType);
  });
  const sp = imp.structures.find((s) => s.splice)!;
  assert.equal(sp.splice!.markDir, -1);
  assert.equal(sp.splice!.reelAfter, 'R-2');
  assert.equal(imp.structures[imp.structures.length - 1].patch, true);
  // same answer as the hand-built route
  const shot = { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 };
  const d = expectedDisplayM(r, { groundFt: 6000 }, shot);
  const a = locate({ route: r, displayM: d, ...shot });
  const b = locate({ route: imp, displayM: d, ...shot });
  assert.equal(b.where.spanFrom, a.where.spanFrom);
  assert.ok(Math.abs(a.groundFt - b.groundFt) < 2, `${a.groundFt} vs ${b.groundFt}`);
});

test('geojson: a line digitized B to A, with aEndId, still runs A to B', () => {
  const r = example();
  const imp = importGeoJSON(toGeoJSON(r, { reverseLine: true }), mapping(r, { aEndId: 'HRG-HUT' }));
  assert.equal(imp.structures[0].id, 'HRG-HUT');
  assert.equal(imp.structures[imp.structures.length - 1].id, 'FDH-KB');
  imp.structures.forEach((s, i) => assert.ok(Math.abs(s.spanFt - r.structures[i].spanFt) < 1.5, s.id));
});

test('geojson: ordered by a sequence property, recorded spans in meters', () => {
  const r = example();
  const m = mapping(r, { lengthUnits: 'm' });
  (m.structures as any).sequence = 'SEQ';
  (m.structures as any).spanFt = 'SPAN';
  (m.structures as any).riserFt = { path: 'RISER', units: 'ft' };
  (m.structures as any).slackFt = { path: 'SLACK_LEN', units: 'ft' };
  (m.structures as any).splice.coilFtEachSide = { path: 'COIL', units: 'ft' };
  const fc = toGeoJSON(r, { seq: true, spansM: true });
  fc.features = fc.features.filter((f: any) => f.geometry.type === 'Point'); // no line at all
  const imp = importGeoJSON(fc, m);
  assert.equal(imp.meta?.orderedBy, 'sequence values');
  imp.structures.forEach((s, i) => assert.ok(Math.abs(s.spanFt - r.structures[i].spanFt) < 1e-6, `${s.id} ${s.spanFt}`));
  assert.equal(imp.structures[1].riserFt, 30);
});

test('geojson: a closure recorded as total coil gives the same route as per-side coil; both is refused', () => {
  const r = example();
  const m = mapping(r);
  (m.structures as any).splice = { id: 'CLOSURE', coilFtTotal: 'COIL_TOTAL', reelAfter: 'NEW_REEL', markStart: 'REEL_START', markDir: 'REEL_DIR' };
  const imp = importGeoJSON(toGeoJSON(r), m);
  const sp = imp.structures.find((s) => s.splice)!;
  assert.equal(sp.splice!.coilFtTotal, 120);
  assert.equal(sp.splice!.coilFtEachSide, undefined);
  const shot = { iorUsed: 1.4682, lambdaNm: 1550, launchM: 1000 };
  const d = expectedDisplayM(r, { groundFt: 8000 }, shot);
  assert.ok(Math.abs(locate({ route: imp, displayM: d, ...shot }).groundFt - locate({ route: r, displayM: d, ...shot }).groundFt) < 2);
  (m.structures as any).splice.coilFtEachSide = 'COIL';
  assert.throws(() => importGeoJSON(toGeoJSON(r), m), /both coilFtEachSide and coilFtTotal/);
});

test('geojson: bad data is refused with a clear reason', () => {
  const r = example();
  const far = toGeoJSON(r, { shuffle: false });
  far.features[10].geometry.coordinates = [-69.5, 44.9];
  assert.throws(() => importGeoJSON(far, mapping(r)), /P-10 is [\d,]+ ft from the cable line/);
  const dup = toGeoJSON(r, { seq: true, shuffle: false });
  dup.features[5].properties.SEQ = dup.features[4].properties.SEQ;
  const m = mapping(r);
  (m.structures as any).sequence = 'SEQ';
  assert.throws(() => importGeoJSON(dup, m), /sequence 50 is used by both/);
  assert.throws(() => importGeoJSON({ type: 'Feature' }, mapping(r)), /FeatureCollection/);
  assert.throws(() => importGeoJSON(toGeoJSON(r), { ...mapping(r), structures: { id: 'X', bogus: 1 } }), /bogus|Unrecognized/);
  const noLine = toGeoJSON(r);
  noLine.features = noLine.features.filter((f: any) => f.geometry.type === 'Point');
  assert.throws(() => importGeoJSON(noLine, { ...mapping(r), order: 'geometry' }), /needs the cable line/);
});

test('geojson: unknown structure types warn; the file provider imports a .geojson + .mapping.json pair', async () => {
  const r = example();
  const fc = toGeoJSON(r);
  for (const f of fc.features) if (f.properties?.STRUCT_TYPE === 'Wood Pole') f.properties.STRUCT_TYPE = 'Joint Use Pole';
  const p7 = fc.features.find((f: any) => f.properties?.STRUCT_NAME === 'P-7');
  p7.properties.STRUCT_TYPE = 'Mystery Box';
  const imp = importGeoJSON(fc, mapping(r));
  assert.equal(imp.structures[5].kind, 'pole', 'a vendor word with "pole" in it is a pole');
  assert.equal(imp.structures.find((s) => s.id === 'P-7')?.kind, 'pole', 'an unknown type falls back to the default kind');
  assert.ok((imp.meta?.importWarnings as string[]).some((w) => /1 structure type value was not recognized/.test(w)), JSON.stringify(imp.meta?.importWarnings));
  const dir = mkdtempSync(join(tmpdir(), 'bsx-geo-'));
  writeFileSync(join(dir, 'harrow.geojson'), JSON.stringify(toGeoJSON(r)));
  writeFileSync(join(dir, 'harrow.mapping.json'), JSON.stringify(mapping(r)));
  const p = new FileProvider({ env: { ROUTES_DIR: dir } });
  const list = await p.listRoutes();
  assert.deepEqual(list.map((x) => x.id), ['file:harrow-geo']);
  assert.ok(Math.abs(list[0].lengthFt - 9373) < 3, String(list[0].lengthFt));
});
