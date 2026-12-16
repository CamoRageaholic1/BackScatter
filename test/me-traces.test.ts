/**
 * DELETE /v1/me/traces without a database (backbone step I9, ISC-56 on the memory driver): every trace the caller keeps
 * goes, in memory and in PERSIST_DIR, a trace only on disk (let go of by the memory limit) too; another key's traces stay,
 * the same file uploaded by another key included. Scope locate, audited as delete with the count and the address.
 * Fake SOR doubles only.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { TraceStore } from '../src/store.js';
import { makeAnalyzer } from '../src/tools/service.js';
import { MemoryTraceRepo } from '../src/trace-repo.js';
import { fakeDeps, fakeSor, KEY, KEY2, testConfig } from './service-doubles.js';

const READER = 'reader-key-0123456789abcdef';
const bearer = (k: string) => ({ authorization: `Bearer ${k}` });

describe('DELETE /v1/me/traces (memory and PERSIST_DIR)', () => {
  let dir: string;
  let app: FastifyInstance;
  let ownerA: string;
  let ownerB: string;
  const audit: Array<Record<string, unknown>> = [];
  const upload = (bytes: Uint8Array, k: string, name: string) =>
    app.inject({ method: 'POST', url: `/v1/traces?name=${name}`, headers: { ...bearer(k), 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
  const files = (owner: string) => (existsSync(join(dir, owner)) ? readdirSync(join(dir, owner)).filter((f) => /\.(sor|json)$/.test(f)).sort() : []);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bsx-me-'));
    // TRACE_MAX=2: the store keeps two traces in memory, so the third upload lets go of the first (it stays on disk).
    const config = testConfig({ API_KEYS: `${KEY},${KEY2},${READER}:read`, PERSIST_DIR: dir, TRACE_MAX: '2', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '1000' });
    ownerA = config.auth.keyIds[0];
    ownerB = config.auth.keyIds[1];
    app = await buildApp({ config, deps: fakeDeps(), logger: false, auditStream: { write: (s: string) => audit.push(JSON.parse(s)) } });
  });
  after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("deletes every trace of the caller, the one only on disk too, and none of another key's, the same file included", async () => {
    const shared = fakeSor({ comment: 'the same file' });
    const mine: string[] = [];
    for (const [i, bytes] of [fakeSor({ comment: 'a1' }), shared, fakeSor({ comment: 'a3' })].entries()) {
      const r = await upload(bytes, KEY, `a${i}.sor`);
      assert.equal(r.statusCode, 201, r.body);
      mine.push(r.json().id);
    }
    const theirs = await upload(shared, KEY2, 'b.sor');
    assert.equal(theirs.statusCode, 201, theirs.body);
    assert.equal(theirs.json().id, mine[1], 'the same bytes, the same trace id, another owner');
    assert.equal(files(ownerA).length, 6, 'three traces on disk (.sor and .json each)');

    audit.length = 0;
    const d = await app.inject({ method: 'DELETE', url: '/v1/me/traces', headers: bearer(KEY) });
    assert.equal(d.statusCode, 200, d.body);
    assert.deepEqual(d.json(), { deleted: 3 });
    assert.deepEqual(files(ownerA), [], 'nothing of the caller left in PERSIST_DIR');
    const list = await app.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) });
    assert.deepEqual(list.json().traces, []);
    for (const id of mine) {
      const r = await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: bearer(KEY) });
      assert.deepEqual([r.statusCode, r.json().error.code], [404, 'trace_not_found'], id);
    }
    // The other key's copy of the same file, and its files on disk, are untouched.
    assert.equal(files(ownerB).length, 2);
    const b = await app.inject({ method: 'GET', url: `/v1/traces/${mine[1]}`, headers: bearer(KEY2) });
    assert.equal(b.statusCode, 200, 'the other key still reads its trace');
    const rec = audit.filter((a) => a.action === 'delete');
    assert.equal(rec.length, 1);
    assert.equal(rec[0].count, 3);
    assert.equal(rec[0].key_id, ownerA);
    assert.ok(typeof rec[0].ip === 'string', 'a write carries the address');
    assert.ok(!('trace_id' in rec[0]));

    const again = await app.inject({ method: 'DELETE', url: '/v1/me/traces', headers: bearer(KEY) });
    assert.deepEqual([again.statusCode, again.json()], [200, { deleted: 0 }], 'nothing left: 0, not an error');
  });

  it('needs the locate scope, as deleting one trace does', async () => {
    const r = await app.inject({ method: 'DELETE', url: '/v1/me/traces', headers: bearer(READER) });
    assert.deepEqual([r.statusCode, r.json().error.code], [403, 'forbidden']);
    assert.equal((await app.inject({ method: 'DELETE', url: '/v1/me/traces' })).statusCode, 401);
  });
});

describe('DELETE /v1/me/traces that fails part way (review finding, 2026-12-15)', () => {
  it('is audited as a failed delete, like the erase, and answers the error', async () => {
    const deps = fakeDeps();
    const repo = new MemoryTraceRepo(new TraceStore({ ttlMs: 3600e3, maxEntries: 100, maxBytes: 1024 ** 3, analyze: makeAnalyzer(deps) }));
    // the database stops answering after some batches have committed
    repo.deleteAll = async () => {
      throw Object.assign(new Error('the database stopped answering'), { code: '57P01' });
    };
    const audit: Array<Record<string, unknown>> = [];
    const app = await buildApp({ config: testConfig({ API_KEYS: KEY }), deps, repo, logger: false, auditStream: { write: (s: string) => audit.push(JSON.parse(s)) } });
    try {
      const d = await app.inject({ method: 'DELETE', url: '/v1/me/traces', headers: bearer(KEY) });
      assert.ok(d.statusCode >= 500, d.body);
      const rec = audit.filter((a) => a.action === 'delete');
      assert.equal(rec.length, 1, 'one audit record of the failed delete-all');
      assert.equal(rec[0].ok, false);
      assert.equal(typeof rec[0].status, 'string');
    } finally {
      await app.close();
    }
  });
});
