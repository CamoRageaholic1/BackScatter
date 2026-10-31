// The page places sample k at offset_m + k * spacing_m (offset_m: the distance of sample 0 on the OTDR scale, from
// GET /v1/traces/:id/samples; a response without it starts at 0). Pure helpers between markers in app.js.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
const src = /\/\/ <samples>([\s\S]*?)\/\/ <\/samples>/.exec(js)?.[1] ?? '';
type S = { n: number; spacing_m: number; bin_m: number; offset_m?: number };
type H = {
  sampleOffset: (s: S) => number; sampleX: (s: S, k: number) => number; sampleIndexAt: (s: S, x: number) => number;
  binIndexAt: (s: S, x: number) => number; samplesMinX: (s: S) => number; samplesMaxX: (s: S) => number;
};
const h = new Function(`${src}\nreturn { sampleOffset, sampleX, sampleIndexAt, binIndexAt, samplesMinX, samplesMaxX };`)() as H;

describe('page: samples on the OTDR scale', () => {
  it('has the sample markers in app.js', () => assert.ok(src));

  const ex4: S = { n: 10000, spacing_m: 1.2761, bin_m: 5.1044, offset_m: -151.6 };

  it('sample 0 is at offset_m, sample k at offset_m + k * spacing', () => {
    assert.equal(h.sampleX(ex4, 0), -151.6);
    assert.ok(Math.abs(h.sampleX(ex4, 100) - (-151.6 + 127.61)) < 1e-9);
  });

  it('a value lookup at x = 0 reads sample round(151.6 / spacing)', () => {
    assert.equal(h.sampleIndexAt(ex4, 0), Math.round(151.6 / ex4.spacing_m));
    assert.equal(h.sampleIndexAt(ex4, -151.6), 0);
    assert.equal(h.binIndexAt(ex4, -151.6), 0);
    assert.equal(h.binIndexAt(ex4, 0), Math.floor(151.6 / ex4.bin_m));
  });

  it('the view starts at the offset when it is negative and ends past the last sample', () => {
    assert.equal(h.samplesMinX(ex4), -151.6);
    assert.ok(Math.abs(h.samplesMaxX(ex4) - (-151.6 + 12761)) < 1e-9);
  });

  it('a response without offset_m starts at 0, as before', () => {
    const s: S = { n: 1000, spacing_m: 2, bin_m: 8 };
    assert.equal(h.sampleOffset(s), 0);
    assert.equal(h.sampleX(s, 5), 10);
    assert.equal(h.sampleIndexAt(s, 10), 5);
    assert.equal(h.samplesMinX(s), 0);
    assert.equal(h.samplesMaxX(s), 2000);
  });

  it('a positive offset keeps the view starting at 0', () => {
    const s: S = { n: 1000, spacing_m: 2, bin_m: 8, offset_m: 30 };
    assert.equal(h.samplesMinX(s), 0);
    assert.equal(h.samplesMaxX(s), 2030);
    assert.equal(h.sampleIndexAt(s, 30), 0);
  });

  it('ignores a non-number offset', () => {
    assert.equal(h.sampleOffset({ n: 1, spacing_m: 1, bin_m: 1, offset_m: 'x' as unknown as number }), 0);
  });
});
