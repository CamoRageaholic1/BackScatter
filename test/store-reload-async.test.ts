// With PERSIST_DIR, a trace on disk and not in memory is analyzed again in the analysis pool (TraceStore analyzeAsync,
// through MemoryTraceRepo), never on the calling thread; and GET /v1/traces/:id of an evicted trace keeps the event loop
// turning while it is read back.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { principalFor } from '../src/principal.js';
import { writeSor } from '../src/sor/write.js';
import { TraceStore, type AnalyzeFn, type AnalyzeAsyncFn } from '../src/store.js';
import { defaultDeps } from '../src/tools/deps.js';
import { makeAnalyzer } from '../src/tools/service.js';
import { MemoryTraceRepo } from '../src/trace-repo.js';
import { cutShot, mateShot, passShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';
import { createHash } from 'node:crypto';

const owner = 'kabc0123456789';
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('PERSIST_DIR reload through the analysis pool', () => {
  it('get, mutate, setExpected, reuse and a carrying replace of an evicted trace never analyze on the calling thread', async () => {
    const config = testConfig();
    const deps = defaultDeps(config);
    const dir = mkdtempSync(join(tmpdir(), 'bsx-reload-'));
    const inProcess = makeAnalyzer(deps);
    let armed = false;
    // the store's synchronous analyzer: allowed for the uploads below (put), a failure once the reads start
    const analyze: AnalyzeFn = (b, i) => {
      assert.ok(!armed, 'a persisted trace was analyzed on the calling thread');
      return inProcess(b, i);
    };
    let pooled = 0;
    const analyzeAsync: AnalyzeAsyncFn = (b, i) => {
      pooled++;
      return deps.analyzeAsync!(b, i);
    };
    const store = new TraceStore({ ttlMs: 3600e3, maxEntries: 1, maxBytes: 1 << 30, persistDir: dir, analyze, analyzeAsync, sweepIntervalMs: 0 });
    const repo = new MemoryTraceRepo(store);
    const p = principalFor(owner);
    try {
      const a = passShot().bytes;
      const b = mateShot().bytes;
      const first = await repo.put(p, a, 'a.sor');
      await repo.mutate(p, first.id, () => ({ write: { labels: { 'sor-1': 'patch' } }, result: null }));
      await repo.put(p, b, 'b.sor'); // TRACE_MAX 1: the first leaves memory, its files stay
      assert.equal(store.stats().entries, 1);
      armed = true;

      // two reads at once share one analysis in the pool
      const [g1, g2] = await Promise.all([repo.get(p, first.id), repo.get(p, first.id)]);
      assert.equal(g1?.id, first.id);
      assert.equal(g2?.id, first.id);
      assert.deepEqual(g1?.labels, { 'sor-1': 'patch' }, 'the labels come back from the metadata');
      assert.equal(pooled, 1);

      // each kind of read of an evicted trace goes through the pool
      const reads: Array<[string, () => Promise<unknown>]> = [
        ['get', () => repo.get(p, first.id)],
        ['mutate', () => repo.mutate(p, first.id, (cur) => ({ write: { labels: { ...(cur.labels ?? {}), 'sor-2': 'splice' } }, result: true }))],
        ['setExpected', () => repo.setExpected(p, first.id, 4321)],
        ['reuse', () => repo.reuse(p, sha(a), undefined)],
        ['carrying replace', () => repo.putAnalyzed(p, a, 'a.sor', sha(a), inProcess(a, { fileName: 'a.sor', sha256: sha(a), id: first.id }), { inherit: (prev) => ({ labels: prev.labels }) })],
      ];
      for (const [name, read] of reads) {
        // put the other trace back in memory, so this one is on disk only
        armed = false;
        assert.ok(await repo.get(p, (await repo.reuse(p, sha(b), undefined))!.id));
        armed = true;
        const before: number = pooled;
        const out = await read();
        assert.ok(out !== null, `${name} found the trace`);
        assert.equal(pooled, before + 1, `${name} reloaded through the pool`);
      }
      const kept = await repo.get(p, first.id);
      assert.equal(kept?.expectedM, 4321);
      assert.deepEqual(kept?.labels, { 'sor-1': 'patch', 'sor-2': 'splice' });
    } finally {
      await repo.close();
      await deps.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a trace deleted while it is read back is not brought back', async () => {
    const config = testConfig();
    const deps = defaultDeps(config);
    const dir = mkdtempSync(join(tmpdir(), 'bsx-reload-del-'));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const analyzeAsync: AnalyzeAsyncFn = async (b, i) => {
      await gate;
      return deps.analyzeAsync!(b, i);
    };
    const store = new TraceStore({ ttlMs: 3600e3, maxEntries: 1, maxBytes: 1 << 30, persistDir: dir, analyze: makeAnalyzer(deps), analyzeAsync, sweepIntervalMs: 0 });
    const repo = new MemoryTraceRepo(store);
    const p = principalFor(owner);
    try {
      const first = await repo.put(p, cutShot('G1', 3).bytes, 'a.sor');
      await repo.put(p, mateShot().bytes, 'b.sor');
      const reading = repo.get(p, first.id);
      assert.equal(await repo.delete(p, first.id), true);
      release();
      assert.equal(await reading, null);
      assert.equal(await repo.get(p, first.id), null);
      assert.ok(!existsSync(join(dir, owner, `${first.id}.sor`)));
    } finally {
      await repo.close();
      await deps.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('GET /v1/traces/:id of an evicted trace keeps the event loop turning while it is analyzed again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-reload-http-'));
    // a long analysis timeout, so the slow file is never refused on a loaded machine
    const config = testConfig({ PERSIST_DIR: dir, TRACE_MAX: '1', ANALYZE_TIMEOUT_MS: '60000', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
    const deps = defaultDeps(config);
    const app = await buildApp({ config, deps, logger: false });
    const auth = { authorization: `Bearer ${KEY}` };
    // A file slow to analyze (about 1.3 s here): 1,048,576 samples (the most the parser accepts) at 0.05 m and a 20 us
    // pulse, with 250 saturated -20 dB key events and a flat top. Its cost is the vendored engine's own event fit, which
    // the analysis' work meter does not bound. (The parse review's H2 shape this test used first, 40,000 samples at 1 m
    // and 10 us, is no longer slow: the meter and the exact speedups in src/trace/analyze.ts read it in about 0.2 s.)
    const n = 1_048_576, dx = 0.05, half = n / 2, endM = half * dx, y = new Float32Array(n);
    for (let i = 0; i < n; i++) y[i] = i < half ? -15 - 1.5 * ((i * dx) / 1000) : i < half + 1100 ? -8 : -60 + 0.25 * Math.sin(i * 0.7);
    const events: Array<{ distanceM: number; spliceLossDb: number; reflectanceDb: number; slopeDbPerKm: number; isEnd: boolean; kind: 'saturated' | 'reflective' }> =
      Array.from({ length: 250 }, (_, j) => ({ distanceM: 500 + (j * endM * 0.7) / 249, spliceLossDb: 0.01, reflectanceDb: -20, slopeDbPerKm: 1.5, isEnd: false, kind: 'saturated' }));
    events.push({ distanceM: endM, spliceLossDb: 0, reflectanceDb: -20, slopeDbPerKm: 1.5, isEnd: true, kind: 'reflective' });
    const slow = writeSor({ wavelengthNm: 1550, pulseNs: 20000, groupIndex: 1.4682, backscatterCoefDb: -81.7, spacingM: dx, samplesDb: y, events });
    try {
      const up = async (bytes: Uint8Array) => {
        const r = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });
        assert.equal(r.statusCode, 201, r.body);
        return r.json().id as string;
      };
      const t0 = Date.now();
      const id = await up(slow);
      const analysisMs = Date.now() - t0;
      await up(mateShot().bytes); // pushes the slow one out of memory
      let last = Date.now(), longest = 0;
      const tick = setInterval(() => {
        const t = Date.now();
        longest = Math.max(longest, t - last);
        last = t;
      }, 20);
      try {
        const r = await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: auth });
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(r.json().id, id);
        // let the timer run once more, so a block that ended just now is counted
        await new Promise((r2) => setTimeout(r2, 60));
      } finally {
        clearInterval(tick);
      }
      console.log(`reload of an evicted trace: upload analysis ${analysisMs} ms, longest event-loop gap during the GET ${longest} ms`);
      assert.ok(analysisMs > 400, `the file must be slow to analyze for this test to mean anything (${analysisMs} ms)`);
      assert.ok(longest < 200, `the longest event-loop gap was ${longest} ms while the trace was analyzed again (the analysis takes about ${analysisMs} ms)`);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
