// The PDF and CSV buttons send the trace's expected length (meters) when one is set, and nothing when the box is empty.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
const src = /\/\/ <export>([\s\S]*?)\/\/ <\/export>/.exec(js)?.[1] ?? '';
type B = { profile?: string; connector_kind?: string; launch_end?: string | number; receive_start?: string | number };
const exportQuery = new Function(`${src}\nreturn exportQuery;`)() as (b: B, expectedM?: number) => string;

describe('page: export query', () => {
  it('has the export markers in app.js', () => assert.ok(src));

  it('includes expected_length_m (meters) with the grade settings when set', () => {
    const q = exportQuery({ profile: 'tia-os2', connector_kind: 'upc' }, 5000);
    assert.equal(q, '?profile=tia-os2&connector_kind=upc&expected_length_m=5000');
    assert.match(exportQuery({}, 1523.457), /^\?expected_length_m=1523\.457$/);
  });

  it('omits it when empty or not a usable number', () => {
    assert.equal(exportQuery({ profile: 'p' }, undefined), '?profile=p');
    assert.equal(exportQuery({}, undefined), '');
    assert.equal(exportQuery({}, 0), '');
    assert.equal(exportQuery({}, Number.NaN), '');
  });

  it('the buttons build their URL with reportQuery, and the labeled .sor does not', () => {
    // (the open trace's id is taken once, so the reply's length is adopted for the trace the file is of)
    assert.match(js, /var id = state\.traceId;[\s\S]{0,400}'\/v1\/traces\/' \+ id \+ '\/' \+ suffix \+ \(suffix === 'labeled\.sor' \? '' : reportQuery\(\)\)/);
    assert.match(js, /fiberDownload\('report\.pdf'/);
    assert.match(js, /fiberDownload\('events\.csv'/);
  });
});
