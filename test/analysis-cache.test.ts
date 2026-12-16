/**
 * The database driver's analysis cache (src/db/analysis-cache.ts), with no database and a fake clock: nothing stays past
 * its maximum age, read or not; the byte budget drops the least recently used first; misses on one key load once.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { adopt, AnalysisCache, cacheKey } from '../src/db/analysis-cache.js';
import { sha256Of } from '../src/blob-store.js';
import { makeAnalyzer } from '../src/tools/service.js';
import { fakeDeps, fakeSor } from './service-doubles.js';

const ORG = '3f2b8a90-1c4d-4e5f-8a6b-7c8d9e0f1a2b';
const entry = (comment: string) => {
  const bytes = fakeSor({ comment });
  const sha = sha256Of(bytes);
  const a = makeAnalyzer(fakeDeps())(bytes, { fileName: 'x.sor', sha256: sha, id: sha.slice(0, 16) });
  return { key: cacheKey(ORG, sha, undefined), sha, v: adopt(a, sha, bytes) };
};

describe('the analysis cache', () => {
  it('an entry is gone once its maximum age has passed, whether it was read meanwhile or not', () => {
    const clock = { t: 1_000_000 };
    const c = new AnalysisCache({ maxBytes: 1 << 28, maxAgeMs: 60_000, now: () => clock.t });
    const a = entry('aged-a');
    const b = entry('aged-b');
    c.set(a.key, a.v);
    clock.t += 30_000;
    c.set(b.key, b.v);
    assert.equal(c.get(a.key), a.v, 'a read within the age');
    clock.t += 30_000;
    assert.equal(c.get(a.key), undefined, 'reading it did not make it younger');
    assert.equal(c.get(b.key), b.v);
    clock.t += 30_000;
    assert.equal(c.stats().entries, 1, 'b is past its age but nobody read it yet');
    assert.equal(c.sweep(), 1, 'the sweep drops it without a read');
    assert.deepEqual(c.stats(), { entries: 0, bytes: 0 });
  });

  it('past the byte budget the least recently used goes first; the newest always stays', () => {
    const a = entry('lru-a');
    const b = entry('lru-b');
    const one = a.v.bytes.byteLength + (a.v.sor.data.samplesDb?.byteLength ?? 0) + 4096;
    const c = new AnalysisCache({ maxBytes: one + 10, maxAgeMs: 3600_000 });
    c.set(a.key, a.v);
    c.set(b.key, b.v);
    assert.equal(c.get(a.key), undefined);
    assert.equal(c.get(b.key), b.v);
  });

  it('misses on one key at once load once, and a load that finds no bytes is not kept', async () => {
    const c = new AnalysisCache({ maxBytes: 1 << 28, maxAgeMs: 3600_000 });
    const a = entry('once');
    let loads = 0;
    const load = async () => {
      loads++;
      await new Promise((r) => setImmediate(r));
      return a.v;
    };
    const got = await Promise.all([c.through(a.key, load), c.through(a.key, load), c.through(a.key, load)]);
    assert.equal(loads, 1);
    assert.ok(got.every((g) => g === a.v));
    const missing = entry('missing');
    assert.equal(await c.through(missing.key, async () => null), null);
    assert.equal(c.stats().entries, 1);
    c.dropBytes(ORG, a.sha);
    assert.deepEqual(c.stats(), { entries: 0, bytes: 0 });
  });
});
