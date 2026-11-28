/** Bounded persisted listing: the per-owner cap reaches the disk, and listRows reads only the newest few files. */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { TraceStore } from '../src/store.js';
import { makeAnalyzer } from '../src/tools/service.js';
import { fakeDeps, fakeSor, storeOf, testCtx } from './service-doubles.js';
import { fiberFile } from '../src/tools/workbench.js';

const deps = fakeDeps();
const mk = (dir: string, cap: number, maxEntries = 100) =>
  new TraceStore({ ttlMs: 1e9, maxEntries, maxBytes: 1 << 30, maxPerOwner: cap, analyze: makeAnalyzer(deps), persistDir: dir, sweepIntervalMs: 0 });
const jsons = (dir: string, owner: string) => readdirSync(join(dir, owner)).filter((f) => f.endsWith('.json'));
const ageOf = (dir: string, owner: string, id: string, secondsAgo: number) => {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(join(dir, owner, `${id}.json`), t, t);
};

describe('persisted trace cap and listing', () => {
  it('the per-owner cap removes that owner\'s oldest persisted files, not another owner\'s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-cap-'));
    try {
      const s = mk(dir, 3);
      const other = s.put('bob', fakeSor({ comment: 'bob' }), 'b.sor');
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const e = s.put('alice', fakeSor({ comment: `a${i}` }), `a${i}.sor`);
        ids.push(e.id);
        ageOf(dir, 'alice', e.id, 100 - i * 10); // a0 oldest
      }
      const fourth = s.put('alice', fakeSor({ comment: 'a3' }), 'a3.sor');
      assert.equal(jsons(dir, 'alice').length, 3);
      assert.ok(!jsons(dir, 'alice').includes(`${ids[0]}.json`), 'oldest gone');
      assert.ok(!readdirSync(join(dir, 'alice')).some((f) => f.startsWith(ids[0])), 'its .sor too');
      assert.ok(jsons(dir, 'alice').includes(`${fourth.id}.json`));
      assert.equal(s.get('alice', ids[0]), null);
      assert.equal(jsons(dir, 'bob').length, 1);
      assert.ok(s.get('bob', other.id));
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('LRU memory eviction (global entry limit) still keeps the persisted copy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-cap-'));
    try {
      const s = mk(dir, 10, 1);
      const a = s.put('k', fakeSor({ comment: 'one' }), 'a.sor');
      s.put('k', fakeSor({ comment: 'two' }), 'b.sor');
      assert.equal(jsons(dir, 'k').length, 2);
      assert.ok(s.get('k', a.id), 'reloads from disk');
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('listRows with more persisted files than the cap lists at most the cap and reads at most limit + margin files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-cap-'));
    try {
      const writer = mk(dir, 1000);
      const ids: string[] = [];
      for (let i = 0; i < 40; i++) {
        const e = writer.put('k', fakeSor({ comment: `c${i}` }), `f${i}.sor`);
        ids.push(e.id);
        ageOf(dir, 'k', e.id, 1000 - i); // later i = newer
      }
      writer.close();
      // A fresh store (restart) with a smaller cap: nothing in memory, 40 files on disk.
      const s = mk(dir, 5);
      let reads = 0;
      const priv = s as unknown as { readMeta: (p: string) => unknown };
      const orig = priv.readMeta.bind(s);
      priv.readMeta = (p: string) => {
        reads++;
        return orig(p);
      };
      const rows = s.listRows('k');
      assert.equal(rows.length, 5);
      assert.deepEqual(rows.map((r) => r.id), ids.slice(-5), 'the newest five, oldest first');
      assert.ok(reads <= 5 + 8, `read ${reads} files`);
      assert.ok(reads >= 5);
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('traces stored in the same millisecond list in the order their files were written, the same on every call', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-cap-'));
    try {
      // createdAt has millisecond resolution; on a fast disk (or a busy machine) several uploads share one. Freeze the clock
      // to make that certain, then age the files so the write order is what the disk says.
      const t0 = Date.now();
      const writer = new TraceStore({ ttlMs: 1e9, maxEntries: 100, maxBytes: 1 << 30, maxPerOwner: 1000, analyze: makeAnalyzer(deps), persistDir: dir, sweepIntervalMs: 0, now: () => t0 });
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) {
        const e = writer.put('k', fakeSor({ comment: `same-ms-${i}` }), `f${i}.sor`);
        ids.push(e.id);
        ageOf(dir, 'k', e.id, 1000 - i);
      }
      writer.close();
      const s = mk(dir, 5);
      const first = s.listRows('k').map((r) => r.id);
      assert.deepEqual(first, ids.slice(-5), 'the newest five, oldest first');
      assert.deepEqual(s.listRows('k').map((r) => r.id), first, 'and again');
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hostile metadata files do not crash the list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-cap-'));
    try {
      const s = mk(dir, 20);
      const good = s.put('k', fakeSor({ comment: 'good' }), 'g.sor');
      s.close();
      const hostile: Record<string, string> = {
        '0000000000000001': 'null',
        '0000000000000002': JSON.stringify({ expiresAt: 1e308, createdAt: 1e308, header: 'x', fileName: 7 }),
        '0000000000000003': JSON.stringify({ expiresAt: 'soon', createdAt: [], header: { n: {} } }),
        '0000000000000004': JSON.stringify({ expiresAt: Date.now() + 1e9, createdAt: -1e300, fileName: { a: 1 }, header: [1, 2] }),
        '0000000000000005': '{"expiresAt":' + '9'.repeat(5 * 1024 * 1024) + '}',
        '0000000000000006': '[[[[[[[[[[[[[[[[',
        '0000000000000007': JSON.stringify({ expiresAt: Date.now() + 1e9, createdAt: Number.NaN, header: { endM: 'x', events: 'y' } }),
      };
      for (const [id, body] of Object.entries(hostile)) writeFileSync(join(dir, 'k', `${id}.json`), body);
      const fresh = mk(dir, 20);
      const rows = fresh.listRows('k');
      assert.ok(rows.some((r) => r.id === good.id));
      for (const r of rows) assert.match(r.id, /^[a-f0-9]{16}$/);
      fresh.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('exports with an expected length and no fault', () => {
  it('report.pdf and events.csv still export, with a plain note, not a 422', async () => {
    const ctx = testCtx({}, { ...fakeDeps(), pickFaultEvent: () => { throw new Error('no events'); } });
    const e = storeOf(ctx).put('test', fakeSor(), 'x.sor');
    const csv = await fiberFile(ctx, e.id, 'csv', { expected_length_m: 1000 });
    assert.equal(csv.contentType.startsWith('text/csv'), true);
    const pdf = await fiberFile(ctx, e.id, 'pdf', { expected_length_m: 1000 });
    assert.ok(pdf.bytes.byteLength > 500);
    const raw = Buffer.from(pdf.bytes);
    let text = '';
    for (const m of raw.toString('latin1').matchAll(/stream\r?\n/g)) {
      const from = (m.index ?? 0) + m[0].length;
      try { text += inflateSync(raw.subarray(from, raw.indexOf('endstream', from))).toString('latin1'); } catch { /* not flate */ }
    }
    const decoded = [...text.matchAll(/<([0-9a-f]+)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join('');
    assert.match(decoded, /could not be checked/);
    assert.ok(Buffer.from(csv.bytes).length > 0);
    const plain = await fiberFile(ctx, e.id, 'pdf', {});
    assert.ok(plain.bytes.byteLength > 500);
  });
});

describe('review position text (CLI)', () => {
  it('past the launch cable first with the OTDR reading labeled; one plain number with no launch cable', async () => {
    const { reviewWhereText } = await import('../src/agent/review.js');
    const { withUnits } = await import('../src/units.js');
    const FT = 0.3048;
    const point = { x_m: 493 * FT, from_m: 493 * FT, to_m: 493 * FT, display: 'approx. 493 ft' };
    const wide = { x_m: 12400 * FT, from_m: 12268 * FT, to_m: 12631 * FT, display: 'approx. 12,268 ft to 12,631 ft' };
    withUnits('ft', () => {
      assert.equal(reviewWhereText(point, 493 * FT), 'approx. 0.0 ft past the launch cable (the OTDR reads 493 ft)');
      assert.equal(reviewWhereText(wide, 493 * FT), 'approx. 11,775 ft to 12,138 ft past the launch cable (the OTDR reads 12,268 ft to 12,631 ft)');
      assert.equal(reviewWhereText(point, 0), 'approx. 493 ft');
      assert.equal(reviewWhereText(wide, 0), 'approx. 12,268 ft to 12,631 ft');
    });
  });
});
