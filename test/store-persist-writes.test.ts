// With PERSIST_DIR, a change to a trace's metadata (labels, hand-added events, expected length, a fresh expiry) rewrites
// the metadata file only; the .sor is written for a new upload, and again only when it is missing or the wrong size.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { TraceStore } from '../src/store.js';
import { makeAnalyzer } from '../src/tools/service.js';
import { fakeDeps, fakeSor } from './service-doubles.js';

const owner = 'kabc0123456789';

describe('PERSIST_DIR writes', () => {
  it('a label, an expected length, a hand-added event and a reuse leave the .sor file alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-writes-'));
    const store = new TraceStore({ ttlMs: 3600e3, maxEntries: 10, maxBytes: 1 << 30, persistDir: dir, analyze: makeAnalyzer(fakeDeps()), sweepIntervalMs: 0 });
    try {
      const bytes = fakeSor({ pad: 2 * 1024 * 1024 });
      const e = store.put(owner, bytes, 'big.sor');
      const sor = join(dir, owner, `${e.id}.sor`), meta = join(dir, owner, `${e.id}.json`);
      const ino = () => statSync(sor).ino;
      const first = ino();
      assert.ok(store.setLabels(owner, e.id, { 'sor-1': 'patch' }));
      assert.equal(store.setExpected(owner, e.id, 4321), true);
      assert.ok(store.setManual(owner, e.id, [{ id: 'man-1', xM: 100, type: 'nonreflective', lossDb: 0.1, reflDb: null, saturated: false, attBeforeDbPerKm: null, flags: [] }]));
      assert.ok(store.reuse(owner, createHash('sha256').update(bytes).digest('hex'), undefined));
      assert.equal(ino(), first, 'the .sor was not written again');
      const m = JSON.parse(readFileSync(meta, 'utf8'));
      assert.equal(m.expectedM, 4321);
      assert.deepEqual(m.labels, { 'sor-1': 'patch' });
      assert.equal(m.added.length, 1);
      // missing, or the wrong size: written again
      unlinkSync(sor);
      store.setExpected(owner, e.id, 1000);
      assert.equal(statSync(sor).size, bytes.byteLength);
      assert.deepEqual(new Uint8Array(readFileSync(sor)), bytes);
      truncateSync(sor, 100);
      store.setExpected(owner, e.id, 2000);
      assert.equal(statSync(sor).size, bytes.byteLength);
      // a new upload of the same file always writes its bytes
      const before = ino();
      store.put(owner, bytes, 'big.sor');
      assert.notEqual(ino(), before);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
