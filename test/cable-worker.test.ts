// The cable batch's work (the summary and every fiber's grade and shot quality) runs in an analysis worker: the same bytes
// as in process, the same path for POST /v1/cable, the cable PDF and CSV and MCP cable_summary, and the event loop keeps
// turning while a large batch is worked out (432 fibers of 1,000 events).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { principalFor } from '../src/principal.js';
import { parseSor } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { TraceStore } from '../src/store.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes, makeAnalyzer } from '../src/tools/service.js';
import type { Deps, ServiceCtx } from '../src/tools/types.js';
import { cable, cableFile } from '../src/tools/workbench.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { MemoryTraceRepo } from '../src/trace-repo.js';
import { withUnits } from '../src/units.js';
import { callTool } from '../src/tools/defs.js';
import { cannotTellShot, cutShot, failCannotTellShot, failShot, mateShot, notGradedShot, passShot } from './page-shots.js';
import { KEY, testConfig } from './service-doubles.js';

const env = { RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' };

/** The key's owner id, as the store files its traces. */
async function ownerOf(config: ReturnType<typeof testConfig>): Promise<string> {
  const app = await buildApp({ config, deps: { ...defaultDeps(config) }, logger: false });
  try {
    return (await app.inject({ method: 'GET', url: '/v1/status', headers: { authorization: `Bearer ${KEY}` } })).json().auth.key_id;
  } finally {
    await app.close();
  }
}

describe('the cable batch in an analysis worker', () => {
  it('gives the same summary, grades and range words as in process, in feet and in meters, and every cable surface takes the worker', async () => {
    const config = testConfig(env);
    const real = defaultDeps(config);
    let jobs = 0;
    const worker: Deps = { ...real, cableJob: (e, a, i) => (jobs++, real.cableJob!(e, a, i)) };
    const { cableJob: _omit, ...inProcess } = real;
    const repo = new MemoryTraceRepo(new TraceStore({ ttlMs: 3600e3, maxEntries: 1000, maxBytes: 1024 ** 3, analyze: makeAnalyzer(real) }));
    const principal = principalFor(await ownerOf(config));
    const ctxW: ServiceCtx = { config, repo, deps: worker, principal };
    const ctxP: ServiceCtx = { config, repo, deps: inProcess, principal };
    try {
      const ids: string[] = [];
      for (const s of [passShot(), failShot(), cannotTellShot(), failCannotTellShot(), notGradedShot(), cutShot('C1', 3), cutShot('C2', 5), mateShot()]) {
        ids.push((await analyzeBytes(ctxW, s.bytes, s.file, {})).stored.id);
      }
      await repo.setExpected(principal, ids[0], 4000);
      await repo.setExpected(principal, ids[5], 4000);
      const cases: Array<{ trace_ids: string[]; expected_length_m?: number; profile?: string }> = [
        { trace_ids: ids },
        { trace_ids: ids, expected_length_m: 4000 },
        { trace_ids: ids, expected_length_m: 60000, profile: 'iso-iec-14763-3-os2' },
        { trace_ids: [ids[5], ids[6], ids[7]], expected_length_m: 3000 },
        { trace_ids: [ids[2], ids[3]] },
      ];
      const strip = (c: Awaited<ReturnType<typeof cable>>) => JSON.stringify({ summary: c.summary, grades: c.grades, rangeWords: c.rangeWords, stored: c.stored.map((s) => [s.id, s.rev]) });
      for (const units of ['m', 'ft'] as const) {
        for (const a of cases) {
          const p = await withUnits(units, () => cable(ctxP, a));
          const before = jobs;
          const w = await withUnits(units, () => cable(ctxW, a));
          assert.equal(jobs, before + 1, 'the batch went to the worker');
          assert.equal(strip(w), strip(p), `${units} ${JSON.stringify(a)}`);
        }
      }
      // the cable files and MCP cable_summary take the same path
      const before = jobs;
      const csvW = await cableFile(ctxW, { trace_ids: ids, expected_length_m: 4000, format: 'csv', job: { date: '2026-11-29' } });
      const csvP = await cableFile(ctxP, { trace_ids: ids, expected_length_m: 4000, format: 'csv', job: { date: '2026-11-29' } });
      assert.equal(Buffer.from(csvW.bytes).toString('utf8'), Buffer.from(csvP.bytes).toString('utf8'));
      const pdf = await cableFile(ctxW, { trace_ids: ids, format: 'pdf', job: { date: '2026-11-29' } });
      assert.equal(Buffer.from(pdf.bytes).subarray(0, 5).toString('latin1'), '%PDF-');
      const mcpW = await callTool('cable_summary', { trace_ids: ids }, ctxW, 'mcp');
      const mcpP = await callTool('cable_summary', { trace_ids: ids }, ctxP, 'mcp');
      assert.equal(JSON.stringify(mcpW), JSON.stringify(mcpP));
      assert.equal(jobs, before + 3, 'the CSV, the PDF and the MCP tool each ran one worker job');
    } finally {
      await repo.close();
      await real.close?.();
    }
  });

  it('432 fibers of 1,000 events: the event loop keeps turning and GET /healthz answers within 1 s while the batch is worked out', async () => {
    // A short analysis timeout, so the batch (about 50 s of work) is stopped at 3 s: what is measured is the main thread meanwhile.
    const config = testConfig({ ...env, ANALYZE_TIMEOUT_MS: '3000' });
    const deps = defaultDeps(config);
    // one crafted fiber: 999 small non-reflective events and a reflective end on 25,000 samples at 1 m
    const n = 25000, E = 999, y = new Float32Array(n), gap = Math.floor((n - 2000) / (E + 1));
    let lvl = -15, k = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0 && i % gap === 0 && k < E) { lvl -= 0.02; k++; }
      y[i] = i < n - 1500 ? lvl - 0.0002 * i : -60 + 0.5 * Math.sin(i);
    }
    const events: Array<{ distanceM: number; spliceLossDb: number; reflectanceDb: number; slopeDbPerKm: number; isEnd: boolean; kind: 'nonreflective' | 'reflective' }> = Array.from({ length: E }, (_, j) => ({ distanceM: (j + 1) * gap, spliceLossDb: 0.02, reflectanceDb: -60, slopeDbPerKm: 0.2, isEnd: false, kind: 'nonreflective' }));
    events.push({ distanceM: n - 1500, spliceLossDb: 0, reflectanceDb: -45, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' });
    const bytes = writeSor({ wavelengthNm: 1550, pulseNs: 10, groupIndex: 1.4682, backscatterCoefDb: -81.7, spacingM: 1, samplesDb: y, events });
    const sor = parseSor(bytes);
    const trace = analyzeTrace(sor, { fileName: 'f.sor', keepResult: false });
    assert.ok(trace.events.length >= 1000, `${trace.events.length} events`);
    const store = new TraceStore({ ttlMs: 3600e3, maxEntries: 10000, maxBytes: 64 * 1024 ** 3, analyze: makeAnalyzer(deps) });
    const owner = await ownerOf(config);
    const ids = Array.from({ length: 432 }, (_, i) => store.putAnalyzed(owner, bytes, `f${i}.sor`, createHash('sha256').update(`fiber-${i}`).digest('hex'), { sor, trace }).id);
    const app = await buildApp({ config, deps, logger: false, repo: new MemoryTraceRepo(store) });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    let last = Date.now(), longest = 0;
    const tick = setInterval(() => {
      const t = Date.now();
      longest = Math.max(longest, t - last);
      last = t;
    }, 20);
    let running = true, probes = 0, slowest = 0;
    const health = (async () => {
      while (running) {
        const t0 = Date.now();
        const r = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(5000) });
        assert.equal(r.status, 200);
        await r.text();
        slowest = Math.max(slowest, Date.now() - t0);
        probes++;
        await new Promise((r2) => setTimeout(r2, 100));
      }
    })();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/cable`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ trace_ids: ids }) });
      const body = (await r.json()) as { error?: { code: string } };
      running = false;
      await health;
      assert.equal(r.status, 422, JSON.stringify(body).slice(0, 300));
      assert.equal(body.error?.code, 'cable_timeout');
      assert.ok(longest < 1000, `the longest event-loop gap was ${longest} ms (measured 26 ms on a laptop; 50 s on the main thread)`);
      assert.ok(probes >= 10, `${probes} health probes answered`);
      assert.ok(slowest < 1000, `the slowest health probe took ${slowest} ms`);
    } finally {
      running = false;
      clearInterval(tick);
      await app.close();
      await deps.close?.();
    }
  });
});
