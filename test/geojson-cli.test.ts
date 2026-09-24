import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importToFile, inspectGeoJSON } from '../src/geojson-cli.js';
import { FileProvider } from '../src/plant/providers/file.js';

const GEO = 'examples/geojson/fictional-harrow-ridge.geojson';
const MAP = 'examples/geojson/fictional-mapping.json';

test('geojson inspect lists real field names, value sets and hints', () => {
  const r = inspectGeoJSON(JSON.parse(readFileSync(GEO, 'utf8')), 'x.geojson');
  assert.equal(r.geometry.Point, 55);
  assert.equal(r.geometry.LineString, 1);
  const t = r.fields.find((f) => f.name === 'STRUCT_TYPE');
  assert.ok(t && t.values && t.values.some(([v]) => v === 'Wood Pole'));
  assert.ok(r.hints.some((h) => /structure id field: STRUCT_NAME/.test(h)));
  assert.ok(!r.hints.some((h) => /span length field.*SLACK_LEN/.test(h)), 'slack fields are not offered as span lengths');
  assert.throws(() => inspectGeoJSON({ type: 'Feature' }), /FeatureCollection/);
});

test('geojson import writes a route file the file provider serves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bsx-geo-'));
  const res = importToFile(GEO, MAP, dir);
  assert.ok(res.outFile && existsSync(res.outFile));
  assert.equal(res.route.structures.length, 55);
  const fp = new FileProvider({ dir });
  const list = await fp.listRoutes();
  assert.equal(list.length, 1);
  const r = await fp.getRoute(list[0].id);
  assert.equal(r.structures[0].id, 'HRG-HUT');
  assert.equal(r.bEnd.id, 'FDH-KB');
});

test('geojson import refuses a bad mapping with a clear message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bsx-geo-'));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify({ route: { id: 'x' } }));
  assert.throws(() => importToFile(GEO, bad));
});
