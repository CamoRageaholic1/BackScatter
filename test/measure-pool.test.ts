/**
 * The cursor measurements run in a worker pool (src/tools/measure-pool.ts on src/tools/worker-pool.ts):
 *  - the same bytes: every tool on every vendor sample file, single and batched, in meters and feet, errors included,
 *    gives the same JSON through the pool as in process;
 *  - the pool: hard timeout (the worker is replaced and the next job succeeds), a worker that dies, the queue (503), the
 *    per-key cap (429 for that key only), one key never holding every worker, close() (503 shutting_down);
 *  - the worker's sample cache: the samples cross the thread once per trace, a changed fingerprint sends them again, LRU
 *    by entries and bytes;
 *  - the main thread does the owner check and the argument checks: another key's trace and a bad argument never post a job;
 *  - the settings: derived from ANALYZE_*, the timeout above the work budget's worst case.
 * The clock checks (event-loop delay, the single-call cost) are in test/measure-limits.test.ts (npm run test:timing).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { after, describe, it } from 'node:test';
import type { SorFile } from '../src/contract.js';
import { loadConfig, MEASURE_TIMEOUT_MS, MEASURE_WORK } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { MEASURE_LIMITS } from '../src/measure/measure.js';
import { MAX_HEADER_TEXT_BYTES, parseSor } from '../src/sor/parse.js';
import { MEASURE_CACHE, runSampleJob, SampleCache, samplesOf, sorCacheBytes, sorFingerprint, type AnyJob, type SampleJob } from '../src/tools/measure-job.js';
import { MEASURE_WORKER_HEAP, MeasurePool, RetryLaterError } from '../src/tools/measure-pool.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeBytes, ServiceError } from '../src/tools/service.js';
import type { Deps, ServiceCtx } from '../src/tools/types.js';
import { measure, measureMany, type MeasureArgs } from '../src/tools/workbench.js';
import { analyzeTrace, pickFaultEvent } from '../src/trace/analyze.js';
import { withUnits } from '../src/units.js';
import { fakeDeps, fakeSor, KEY, KEY2, testConfig, testCtx } from './service-doubles.js';

const DIR = fileURLToPath(new URL('./fixtures/sor/', import.meta.url));
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.sor')).sort();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const real: Deps = { parseSor, analyzeTrace, pickFaultEvent };
const pool = new MeasurePool({ size: 2, timeoutMs: MEASURE_TIMEOUT_MS, queue: 48, perOwner: 20 });
after(() => pool.close());

/** The same store read in process and through the pool. */
function ctxPair(): { local: ServiceCtx; pooled: ServiceCtx } {
  const local = testCtx({}, real);
  return { local, pooled: { ...local, deps: { ...real, sampleJob: (sor, sha, job, info) => pool.run(sor, sha, job, info) } } };
}

/** Every tool at a cursor, with and without the page's windows; the A-B tools from the cursor to `b`. */
function callsAt(x: number, b: number, top: number): MeasureArgs[] {
  const lo = Math.min(x, b), hi = Math.max(x, b);
  const left: [number, number] = [Math.max(0, x * 0.5), Math.max(0, x * 0.9)];
  const right: [number, number] = [Math.min(top, x + (top - x) * 0.1), Math.min(top, x + (top - x) * 0.4)];
  return [
    { tool: 'level', x_m: x },
    { tool: 'splice', x_m: x },
    { tool: 'splice', x_m: x, left, right },
    { tool: 'reflectance', x_m: x },
    { tool: 'event', x_m: x },
    { tool: 'two_point', a_m: lo, b_m: hi },
    { tool: 'section', a_m: lo, b_m: hi },
    { tool: 'section', a_m: lo, b_m: hi, allow_events: true },
    { tool: 'orl', a_m: lo, b_m: hi },
  ];
}

const J = (v: unknown) => JSON.stringify(v);
const settle = <T>(p: Promise<T>): Promise<{ ok?: string; err?: string }> =>
  p.then((v) => ({ ok: J(v) }), (e: Error & { code?: string; status?: number }) => ({ err: J({ name: e.name, message: e.message, code: e.code, status: e.status, service: e instanceof ServiceError }) }));

describe('measure pool: the same bytes as in process', () => {
  for (const f of FILES) {
    it(`every tool on ${f}`, async () => {
      const { local, pooled } = ctxPair();
      const { stored } = await analyzeBytes(local, new Uint8Array(readFileSync(DIR + f)), f);
      const xs = stored.trace.events.filter((e) => e.type !== 'front').map((e) => e.xM).sort((p, q) => p - q);
      const len = stored.sor.data.n * stored.sor.data.spacingM;
      const top = xs.length ? xs[xs.length - 1] : len * 0.9;
      // a cursor on an event and one between events, each to the last event
      const cursors = [xs[Math.floor(xs.length / 2)] ?? top * 0.5, top * 0.37];
      const all = cursors.flatMap((x) => callsAt(x, top, top));
      // a batch also carries the error entries: off the trace, a missing cursor
      const batch = [...all, { tool: 'level', x_m: len * 2 } as MeasureArgs, { tool: 'two_point', a_m: 1 } as MeasureArgs];
      let compared = 0;
      for (const units of ['m', 'ft'] as const) {
        for (let i = 0; i < batch.length; i += 8) {
          const part = batch.slice(i, i + 8);
          const a = await withUnits(units, () => settle(measureMany(local, stored.id, part)));
          const b = await withUnits(units, () => settle(measureMany(pooled, stored.id, part)));
          assert.equal(b.ok ?? b.err, a.ok ?? a.err, `${f} batch ${i / 8} in ${units}`);
          assert.ok(a.ok, 'the batch itself succeeds; its failing measurements are entries');
          compared += part.length;
        }
      }
      // one call at a time, the errors included (a 400 is thrown, not an entry)
      for (const m of [...callsAt(cursors[0], top, top), { tool: 'orl', a_m: 0, b_m: len * 3 } as MeasureArgs, { tool: 'nope' } as unknown as MeasureArgs]) {
        const a = await settle(measure(local, stored.id, m));
        const b = await settle(measure(pooled, stored.id, m));
        assert.equal(b.ok ?? b.err, a.ok ?? a.err, `${f} ${m.tool}`);
        compared++;
      }
      assert.ok(compared >= 2 * 20 + 11, `compared ${compared}`);
    });
  }

  it('an error thrown inside a measurement comes back as the same error, single (thrown) and batched (an entry)', async () => {
    const good = parseSor(new Uint8Array(readFileSync(DIR + FILES[0])));
    // one sample: the argument check passes (the trace is 1 sample long) but the measurement itself throws a RangeError
    const bad: SorFile = { ...good, data: { ...good.data, samplesDb: new Float32Array(1), n: 1 } };
    const job: SampleJob = { op: 'measure', neighbors: [], calls: [{ tool: 'level', x_m: 0.5 }, { tool: 'splice', x_m: 0.5 }] };
    const inProc = runSampleJob(bad, job);
    const viaPool = await pool.run(bad, 'f'.repeat(64), job, { units: 'm' });
    assert.equal(J(viaPool), J(inProc));
    assert.deepEqual(inProc.outcomes.map((o) => (o.ok ? 'ok' : o.error.name)), ['RangeError', 'RangeError']);
    // the service turns it back into an Error (500 over HTTP, internal_error from callTool) or a measure_failed entry
    const store = testCtx({}, real);
    const { stored } = await analyzeBytes(store, new Uint8Array(readFileSync(DIR + FILES[0])), FILES[0]);
    const ctx: ServiceCtx = { ...store, deps: { ...real, sampleJob: async () => viaPool } };
    await assert.rejects(measure({ ...ctx, deps: { ...real, sampleJob: async () => ({ op: 'measure', outcomes: [viaPool.outcomes[0]] }) } }, stored.id, { tool: 'level', x_m: 1 }), (e: Error) => e.name === 'RangeError' && !(e instanceof ServiceError) && /no usable trace samples/.test(e.message));
    const many = await measureMany(ctx, stored.id, [{ tool: 'level', x_m: 1 }, { tool: 'splice', x_m: 1 }]);
    assert.deepEqual(many.results.map((r) => (r.error as { code: string }).code), ['measure_failed', 'measure_failed']);
  });
});

// ───────────────────────────── pool mechanics (scripted workers) ─────────────────────────────

/** A scripted measure worker: `hang` (the sha256, or a call's `hang`) loops for ever, `die` exits, `throw` throws, anything else answers after the call's `x_m` ms, counting its `spend` units and echoing its `tag`. */
const SCRIPT = `const { parentPort } = require('node:worker_threads');
parentPort.on('message', (m) => {
  const c = (m.job && m.job.calls[0]) || {};
  if (m.sha256 === 'hang' || c.hang) { for (;;) {} }
  if (m.sha256 === 'die') process.exit(3);
  if (m.sha256 === 'throw') throw new TypeError('internal detail at /srv/app/x.ts');
  const value = c.tag === undefined ? { who: m.sha256 } : { who: m.sha256, tag: c.tag };
  setTimeout(() => parentPort.postMessage({ id: m.id, ok: true, out: { op: 'measure', outcomes: [{ ok: true, value, units: c.spend || 0 }] } }), c.x_m || 0);
});`;
const scripted = () => new Worker(SCRIPT, { eval: true });
const TINY = { data: { n: 2, spacingM: 1, samplesDb: new Float32Array(2) }, fixed: { pulseWidthsNs: [10], groupIndex: 1.468, backscatterCoefDb: -80, actualWavelengthNm: 1310 }, general: { wavelengthNm: 1310 }, events: [] } as unknown as SorFile;
const jobOf = (ms = 0): SampleJob => ({ op: 'measure', neighbors: [], calls: [{ tool: 'level', x_m: ms }] });
const who = (out: { outcomes: Array<{ ok: boolean; value?: Record<string, unknown> }> }) => out.outcomes[0].value?.who;
/** A tool stopped in its worker is that tool's error outcome: its status, code and message. */
const errOf = (out: { outcomes: Array<{ ok: boolean; error?: { status?: number; code?: string; message?: string } }> }) => (out.outcomes[0].ok ? 'ok' : `${out.outcomes[0].error?.status} ${out.outcomes[0].error?.code}: ${out.outcomes[0].error?.message}`);
const code = (c: string, status: number) => (e: Error & { code?: string; status?: number }) => e instanceof ServiceError && e.code === c && e.status === status;

describe('measure pool: limits', () => {
  it('a job over the hard timeout is stopped (422 measure_timeout), its worker replaced, and the next job succeeds; the event loop runs meanwhile', async () => {
    const p = new MeasurePool({ size: 1, timeoutMs: 600, queue: 4, workerFactory: scripted });
    try {
      let ticks = 0;
      const iv = setInterval(() => ticks++, 20);
      const t0 = Date.now();
      assert.match(errOf(await p.run(TINY, 'hang', jobOf(), { units: 'm' })), /^422 measure_timeout: The measurement took longer than 1 s/);
      clearInterval(iv);
      assert.ok(Date.now() - t0 < 2500, 'stopped at the timeout');
      assert.ok(ticks >= 15, `the main thread kept running (${ticks} ticks of 20 ms in ${Date.now() - t0} ms)`);
      assert.equal(who(await p.run(TINY, 'next', jobOf(), { units: 'm' })), 'next', 'a fresh worker took over');
      assert.equal(p.stats().workers, 1);
    } finally {
      await p.close();
    }
  });

  it('a worker that dies answers its job 422 measure_failed and is replaced', async () => {
    const p = new MeasurePool({ size: 1, timeoutMs: 5000, queue: 4, workerFactory: scripted });
    try {
      assert.match(errOf(await p.run(TINY, 'die', jobOf(), { units: 'm' })), /^422 measure_failed: The measurement stopped on this trace/);
      // a fixed text: never the worker's own error message (tools recheck F-E)
      assert.equal(errOf(await p.run(TINY, 'die', jobOf(), { units: 'm' })), '422 measure_failed: The measurement stopped on this trace.');
      assert.equal(errOf(await p.run(TINY, 'throw', jobOf(), { units: 'm' })), '422 measure_failed: The measurement stopped on this trace.', 'not the worker\'s own text');
      assert.equal(who(await p.run(TINY, 'after', jobOf(), { units: 'm' })), 'after');
    } finally {
      await p.close();
    }
  });

  it('a job that cannot be sent to the worker fails on its own; the worker stays and runs the next job', async () => {
    const p = new MeasurePool({ size: 1, timeoutMs: 5000, queue: 4, workerFactory: scripted });
    try {
      const unsendable = { op: 'measure', neighbors: [], calls: [{ tool: 'level', x_m: 0, f: () => 1 }] } as unknown as SampleJob;
      await assert.rejects(p.run(TINY, 'x', unsendable, { units: 'm' }), (e: Error) => e.name === 'DataCloneError');
      assert.equal(who(await p.run(TINY, 'next', jobOf(), { units: 'm' })), 'next');
      assert.deepEqual(p.stats(), { workers: 1, busy: 0, waiting: 0 });
    } finally {
      await p.close();
    }
  });

  it('a full queue answers 503 measure_busy; the queued job still runs', async () => {
    const p = new MeasurePool({ size: 1, timeoutMs: 600, queue: 1, workerFactory: scripted });
    try {
      const hang = p.run(TINY, 'hang', jobOf(), { units: 'm', owner: 'a' });
      const queued = p.run(TINY, 'queued', jobOf(), { units: 'm', owner: 'b' });
      await assert.rejects(p.run(TINY, 'third', jobOf(), { units: 'm', owner: 'c' }), code('measure_busy', 503));
      assert.match(errOf(await hang), /^422 measure_timeout/);
      assert.equal(who(await queued), 'queued');
    } finally {
      await p.close();
    }
  });

  it('one key may have perOwner requests in flight (429 too_many_measurements for that key only), and the cap frees as they finish', async () => {
    const p = new MeasurePool({ size: 2, timeoutMs: 5000, queue: 16, perOwner: 2, workerFactory: scripted });
    try {
      const mine = [p.run(TINY, 'a1', jobOf(150), { units: 'm', owner: 'alice' }), p.run(TINY, 'a2', jobOf(150), { units: 'm', owner: 'alice' })];
      await assert.rejects(p.run(TINY, 'a3', jobOf(), { units: 'm', owner: 'alice' }), (e: Error & { code?: string; status?: number }) => code('too_many_measurements', 429)(e) && /limit 2/.test(e.message));
      assert.equal(who(await p.run(TINY, 'b1', jobOf(), { units: 'm', owner: 'bob' })), 'b1', "another key's request goes through");
      await Promise.all(mine);
      assert.equal(who(await p.run(TINY, 'a4', jobOf(), { units: 'm', owner: 'alice' })), 'a4');
    } finally {
      await p.close();
    }
  });

  it('one key never holds every worker: with two workers it runs one job at a time, and another key starts at once', async () => {
    const p = new MeasurePool({ size: 2, timeoutMs: 5000, queue: 16, perOwner: 4, workerFactory: scripted });
    try {
      const done: string[] = [];
      const t0 = Date.now();
      const track = (pr: Promise<unknown>, name: string) => pr.then(() => void done.push(`${name}@${Math.round((Date.now() - t0) / 100)}`));
      const a = [track(p.run(TINY, 'a1', jobOf(400), { units: 'm', owner: 'alice' }), 'a1'), track(p.run(TINY, 'a2', jobOf(400), { units: 'm', owner: 'alice' }), 'a2')];
      await sleep(20);
      assert.deepEqual(p.stats(), { workers: 1, busy: 1, waiting: 1 }, "alice's second job waits for her first; the second worker stays free");
      const b = track(p.run(TINY, 'b1', jobOf(100), { units: 'm', owner: 'bob' }), 'b1');
      await Promise.all([...a, b]);
      assert.equal(done[0].split('@')[0], 'b1', `bob did not wait behind alice: ${done.join(', ')}`);
      assert.deepEqual(done.map((d) => d.split('@')[0]), ['b1', 'a1', 'a2']);
    } finally {
      await p.close();
    }
  });

  it('a request of several tools is one job per tool, queued all or none; the results come back in order, and a tool over the timeout is its own error while the others answer', async () => {
    const p = new MeasurePool({ size: 2, timeoutMs: 600, queue: 16, perOwner: 6, runningPerOwner: 2, workerFactory: scripted });
    try {
      const call = (tag: number, ms: number, hang = false) => ({ tool: 'level', x_m: ms, tag, ...(hang ? { hang: true } : {}) }) as never;
      const job: SampleJob = { op: 'measure', neighbors: [], calls: [call(0, 120), call(1, 10), call(2, 0, true), call(3, 60), call(4, 0)] };
      const t0 = Date.now();
      const out = await p.run(TINY, 'batch', job, { units: 'm', owner: 'alice' });
      assert.deepEqual(out.outcomes.map((o) => (o.ok ? o.value.tag : (o.error as { code?: string }).code)), [0, 1, 'measure_timeout', 3, 4]);
      assert.ok(Date.now() - t0 < 2500, 'the timed-out tool held one worker for its own timeout only');
      // all or none: a request that does not fit the key's cap queues nothing
      await assert.rejects(p.run(TINY, 'big', { op: 'measure', neighbors: [], calls: Array.from({ length: 7 }, (_, i) => call(i, 0)) }, { units: 'm', owner: 'alice' }), code('too_many_measurements', 429));
      assert.equal(p.stats().waiting, 0);
      assert.equal(who(await p.run(TINY, 'after', jobOf(), { units: 'm', owner: 'alice' })), 'after');
    } finally {
      await p.close();
    }
  });

  it('two keys flooding with full 8-tool requests hold one worker each; a third key waits for at most two tools, not a batch', async () => {
    const cfg = testConfig();
    const p = new MeasurePool({ size: 2, timeoutMs: 5000, queue: cfg.measure.queue, perOwner: cfg.measure.perKey!, runningPerOwner: cfg.measure.runningPerKey, workerFactory: scripted });
    try {
      const TOOL_MS = 150;
      const full = (): SampleJob => ({ op: 'measure', neighbors: [], calls: Array.from({ length: 8 }, () => ({ tool: 'splice', x_m: TOOL_MS })) });
      // each flooder keeps two full requests in flight (16 tools, under its cap of 20)
      const floods = ['A', 'C'].flatMap((k) => [p.run(TINY, k + '1', full(), { units: 'm', owner: k }), p.run(TINY, k + '2', full(), { units: 'm', owner: k })]);
      await sleep(TOOL_MS / 3);
      assert.deepEqual(p.stats(), { workers: 2, busy: 2, waiting: 30 });
      const t0 = Date.now();
      assert.equal(who(await p.run(TINY, 'light', jobOf(5), { units: 'm', owner: 'B' })), 'light');
      const waited = Date.now() - t0;
      assert.ok(waited < 2 * TOOL_MS + 250, `the third key waited ${waited} ms (two tools are ${2 * TOOL_MS} ms; a batch is ${8 * TOOL_MS} ms)`);
      for (const out of await Promise.all(floods)) assert.equal(out.outcomes.filter((o) => o.ok).length, 8);
    } finally {
      await p.close();
    }
  });

  it('in a no-key mode a heavy request runs on every worker, and light requests of the same owner (anon) are neither refused nor kept behind it', async () => {
    const cfg = testConfig({ AUTH_MODE: 'local' });
    const p = new MeasurePool({ size: 2, timeoutMs: 5000, queue: cfg.measure.queue, perOwner: cfg.measure.perKey ?? undefined, runningPerOwner: cfg.measure.runningPerKey, fairBy: cfg.measure.fairBy, workerFactory: scripted });
    try {
      const TOOL_MS = 200;
      const heavy = p.run(TINY, 'heavy', { op: 'measure', neighbors: [], calls: Array.from({ length: 8 }, () => ({ tool: 'splice', x_m: TOOL_MS })) }, { units: 'm', owner: 'anon' });
      await sleep(30);
      assert.deepEqual(p.stats(), { workers: 2, busy: 2, waiting: 6 }, 'the heavy request runs on both workers');
      const t0 = Date.now();
      const lights = await Promise.all(Array.from({ length: 5 }, (_, i) => p.run(TINY, 'light' + i, jobOf(5), { units: 'm', owner: 'anon' }).then((o) => ({ who: who(o), ms: Date.now() - t0 }))));
      assert.deepEqual(lights.map((l) => l.who), ['light0', 'light1', 'light2', 'light3', 'light4'], 'none refused');
      const slowest = Math.max(...lights.map((l) => l.ms));
      assert.ok(slowest < 3 * TOOL_MS + 250, `the light requests were served between the heavy one's tools (slowest ${slowest} ms; behind it would be about ${4 * TOOL_MS} ms)`);
      assert.equal((await heavy).outcomes.filter((o) => o.ok).length, 8);
    } finally {
      await p.close();
    }
  });

  it('settings that look small still serve a full request: an 8-tool request fits an idle pool with ANALYZE_QUEUE=1 and with ANALYZE_PER_KEY=1, in every mode', async () => {
    for (const env of [{ ANALYZE_QUEUE: '1' }, { ANALYZE_PER_KEY: '1' }, { ANALYZE_QUEUE: '1', ANALYZE_PER_KEY: '1', ANALYZE_WORKERS: '1' }, { AUTH_MODE: 'local', ANALYZE_QUEUE: '1' }] as Array<Record<string, string>>) {
      const c = testConfig(env);
      assert.ok(c.measure.queue >= 8 && (c.measure.perKey === null || c.measure.perKey >= 8), JSON.stringify(env));
      const p = new MeasurePool({ size: c.measure.workers, timeoutMs: 5000, queue: c.measure.queue, perOwner: c.measure.perKey ?? undefined, runningPerOwner: c.measure.runningPerKey, fairBy: c.measure.fairBy, workerFactory: scripted });
      try {
        const out = await p.run(TINY, 'full', { op: 'measure', neighbors: [], calls: Array.from({ length: 8 }, () => ({ tool: 'level', x_m: 1 })) }, { units: 'm', owner: 'k' });
        assert.equal(out.outcomes.filter((o) => o.ok).length, 8, JSON.stringify(env));
      } finally {
        await p.close();
      }
    }
  });

  it('a request past its deadline: its tools not started leave the queue and answer measure_busy entries, the finished ones answer, however many owners take turns between its tools', async () => {
    // the reviewer's setup: 39 other owners each keep one tool waiting (resubmitting when it ends); X asks for 8 tools.
    // Without a deadline X waited about 159 tools; with it X answers by deadline + one tool.
    const D = 20;
    const fake = () => {
      const w = new EventEmitter() as EventEmitter & Record<string, unknown>;
      w.postMessage = (m: { id: number; job: SampleJob }) => setTimeout(() => w.emit('message', { id: m.id, ok: true, out: { op: 'measure', outcomes: [{ ok: true, value: { who: 'x' }, units: 0 }] } }), D);
      w.ref = w.unref = () => undefined;
      w.terminate = () => Promise.resolve(0);
      return w as unknown as Worker;
    };
    const DEADLINE = 25 * D;
    const p = new MeasurePool({ size: 2, timeoutMs: 7 * D, deadlineMs: DEADLINE, queue: 48, perOwner: 20, workerFactory: fake });
    let stop = false;
    try {
      const others = Array.from({ length: 39 }, (_, i) => (async () => {
        while (!stop) await p.run(TINY, 'o', jobOf(), { units: 'm', owner: 'o' + i }).catch(() => sleep(5));
      })());
      await sleep(100);
      const t0 = Date.now();
      const out = await p.run(TINY, 'x', { op: 'measure', neighbors: [], calls: Array.from({ length: 8 }, () => ({ tool: 'level', x_m: 1 })) }, { units: 'm', owner: 'X' });
      const ms = Date.now() - t0;
      stop = true;
      await Promise.all(others);
      const codes = out.outcomes.map((o) => (o.ok ? 'ok' : (o.error as { code?: string }).code));
      assert.ok(ms <= DEADLINE + 7 * D + 150, `the request took ${ms} ms (deadline ${DEADLINE} ms + one tool's timeout ${7 * D} ms)`);
      assert.ok(codes.includes('measure_busy') && codes.includes('ok'), codes.join(' '));
      assert.match(JSON.stringify(out.outcomes.find((o) => !o.ok)), /waited 1 s for a free measure worker/);
      assert.deepEqual(p.stats().waiting, 0);
    } finally {
      stop = true;
      await p.close();
    }
  });

  it('a request whose client has already gone starts nothing', async () => {
    const p = new MeasurePool({ size: 2, timeoutMs: 5000, queue: 16, perOwner: 16, workerFactory: scripted });
    try {
      const gone = new AbortController();
      gone.abort();
      const out = await p.run(TINY, 'g', { op: 'measure', neighbors: [], calls: Array.from({ length: 3 }, () => ({ tool: 'level', x_m: 100 })) }, { units: 'm', owner: 'page', signal: gone.signal });
      assert.deepEqual(out.outcomes.map((o) => (o.ok ? 'ok' : (o.error as { code?: string }).code)), ['measure_busy', 'measure_busy', 'measure_busy']);
      assert.deepEqual(p.stats(), { workers: 0, busy: 0, waiting: 0 }, 'no worker was started');
    } finally {
      await p.close();
    }
  });

  it('a request whose client has gone: its tools not started leave the queue (the running one ends as usual)', async () => {
    const p = new MeasurePool({ size: 1, timeoutMs: 5000, queue: 16, perOwner: 16, runningPerOwner: 1, workerFactory: scripted });
    try {
      const gone = new AbortController();
      const pending = p.run(TINY, 'g', { op: 'measure', neighbors: [], calls: Array.from({ length: 5 }, (_, i) => ({ tool: 'level', x_m: 150, tag: i }) as never) }, { units: 'm', owner: 'page', signal: gone.signal });
      await sleep(50);
      assert.deepEqual(p.stats(), { workers: 1, busy: 1, waiting: 4 });
      gone.abort();
      assert.deepEqual(p.stats(), { workers: 1, busy: 1, waiting: 0 }, 'the four waiting tools left the queue at once');
      const out = await pending;
      assert.deepEqual(out.outcomes.map((o) => (o.ok ? 'ok' : (o.error as { code?: string }).code)), ['ok', 'measure_busy', 'measure_busy', 'measure_busy', 'measure_busy']);
      assert.match(JSON.stringify(out.outcomes[1]), /closed before this measurement started/);
    } finally {
      await p.close();
    }
  });

  it('close(): the running and the waiting job are answered 503 shutting_down, and so is a job after it', async () => {
    const p = new MeasurePool({ size: 1, timeoutMs: 10000, queue: 4, workerFactory: scripted });
    const running = assert.rejects(p.run(TINY, 'hang', jobOf(), { units: 'm', owner: 'a' }), code('shutting_down', 503));
    const waiting = assert.rejects(p.run(TINY, 'w', jobOf(), { units: 'm', owner: 'b' }), code('shutting_down', 503));
    await sleep(50);
    assert.deepEqual(p.stats(), { workers: 1, busy: 1, waiting: 1 });
    await p.close();
    await running;
    await waiting;
    await assert.rejects(p.run(TINY, 'late', jobOf(), { units: 'm' }), code('shutting_down', 503));
  });
});

// ───────────────────────────── the sample cache ─────────────────────────────

describe('measure pool: the sample cache', () => {
  it('the samples cross the thread once per trace; another trace, or the same sha256 with other samples, sends them again', async () => {
    const posted: string[] = [];
    const TSX_BOOT = "const { workerData } = require('node:worker_threads'); import('tsx/esm/api').then((api) => { api.register(); return import(workerData.url); });";
    const p = new MeasurePool({
      size: 1, timeoutMs: 20000, queue: 4,
      workerFactory: () => {
        const w = new Worker(TSX_BOOT, { eval: true, workerData: { url: new URL('../src/tools/measure-worker.ts', import.meta.url).href, cache: MEASURE_CACHE } });
        const send = w.postMessage.bind(w);
        w.postMessage = (m: { sor?: unknown; op?: string }) => {
          posted.push(m.sor ? 'sor' : String(m.op));
          send(m);
        };
        return w;
      },
    });
    try {
      const a = parseSor(new Uint8Array(readFileSync(DIR + FILES[1])));
      const b = parseSor(new Uint8Array(readFileSync(DIR + FILES[2])));
      const job: SampleJob = { op: 'measure', neighbors: [], calls: [{ tool: 'level', x_m: 100 }] };
      const r1 = await p.run(a, 'a'.repeat(64), job, { units: 'm' });
      const r2 = await p.run(a, 'a'.repeat(64), job, { units: 'm' });
      assert.equal(J(r2), J(r1));
      assert.equal(J(r1), J(runSampleJob(a, job)), 'cached or sent, the same answer as in process');
      assert.deepEqual(posted, ['job', 'sor', 'job'], 'the second job on the same trace did not send the samples');
      await p.run(b, 'b'.repeat(64), job, { units: 'm' });
      assert.deepEqual(posted.slice(3), ['job', 'sor']);
      // same sha256, other samples (cannot happen for real: the sha256 is of the bytes): the fingerprint sends them again
      const shorter: SorFile = { ...a, data: { ...a.data, samplesDb: a.data.samplesDb.slice(0, 1000), n: 1000 } };
      const r3 = await p.run(shorter, 'a'.repeat(64), job, { units: 'm' });
      assert.deepEqual(posted.slice(5), ['job', 'sor']);
      assert.equal(J(r3), J(runSampleJob(shorter, job)));
    } finally {
      await p.close();
    }
  });

  it('LRU by entries and by bytes; a trace bigger than the cache is not kept', () => {
    const mk = (n: number): SorFile => ({ data: { n, spacingM: 1, samplesDb: new Float32Array(n) }, events: [] }) as unknown as SorFile;
    const s1 = mk(1000), s2 = mk(1000), s3 = mk(1000);
    const per = sorCacheBytes(s1);
    const byCount = new SampleCache({ maxBytes: 1 << 30, maxEntries: 2 });
    byCount.put('1', sorFingerprint(s1), s1);
    byCount.put('2', sorFingerprint(s2), s2);
    assert.equal(byCount.get('1', sorFingerprint(s1)), s1, 'a hit refreshes 1');
    byCount.put('3', sorFingerprint(s3), s3);
    assert.equal(byCount.get('2', sorFingerprint(s2)), null, '2 was the least recently used');
    assert.equal(byCount.get('1', sorFingerprint(s1)), s1);
    assert.equal(byCount.get('1', 'other'), null, 'a fingerprint that does not match is a miss');
    const byBytes = new SampleCache({ maxBytes: 2 * per + 10, maxEntries: 100 });
    byBytes.put('1', sorFingerprint(s1), s1);
    byBytes.put('2', sorFingerprint(s2), s2);
    byBytes.put('3', sorFingerprint(s3), s3);
    assert.deepEqual(byBytes.stats(), { entries: 2, bytes: 2 * per });
    assert.equal(byBytes.get('1', sorFingerprint(s1)), null);
    const big = mk(10000);
    byBytes.put('big', sorFingerprint(big), big);
    assert.equal(byBytes.get('big', sorFingerprint(big)), null, 'bigger than the whole cache: measured, not kept');
    assert.equal(byBytes.stats().entries, 2);
    // the defaults hold at least seven traces of the largest size the parser accepts (1,048,576 samples, 4 MiB each)
    assert.ok(MEASURE_CACHE.maxBytes >= 7 * (4 * 1048576 + 4096));
  });
});

// ───────────────────────────── the main thread's part ─────────────────────────────

describe('measure pool: what stays on the main thread', () => {
  it("another key's trace (404) and a bad argument (400) never post a job; a good request posts one job with what was read", async () => {
    const jobs: Array<{ sha: string; job: AnyJob; owner: string; units: string }> = [];
    const deps: Deps = { ...fakeDeps(), sampleJob: async (sor, sha, job, info) => (jobs.push({ sha, job, owner: info.owner, units: info.units }), runSampleJob(sor, job)) };
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps, logger: false });
    try {
      const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor()) });
      const id = up.json().id as string;
      const theirs = await app.inject({ method: 'POST', url: `/v1/traces/${id}/measure`, headers: { authorization: `Bearer ${KEY2}` }, payload: { tool: 'level', x_m: 100 } });
      assert.equal(theirs.statusCode, 404);
      assert.equal(theirs.json().error.code, 'trace_not_found');
      const off = await app.inject({ method: 'POST', url: `/v1/traces/${id}/measure`, headers: { authorization: `Bearer ${KEY}` }, payload: { tool: 'level', x_m: 99999 } });
      assert.equal(off.statusCode, 400);
      assert.match(off.json().error.message, /x_m \(99999 m\) is off the trace/);
      const allBad = await app.inject({ method: 'POST', url: `/v1/traces/${id}/measure`, headers: { authorization: `Bearer ${KEY}` }, payload: { tools: [{ tool: 'level', x_m: 99999 }, { tool: 'two_point', a_m: 1 }] } });
      assert.equal(allBad.statusCode, 200);
      assert.deepEqual(allBad.json().results.map((r: { error: { code: string } }) => r.error.code), ['invalid_request', 'invalid_request']);
      assert.equal(jobs.length, 0, 'nothing was posted');
      const ok = await app.inject({ method: 'POST', url: `/v1/traces/${id}/measure?units=ft`, headers: { authorization: `Bearer ${KEY}` }, payload: { tools: [{ tool: 'level', x_m: 100 }, { tool: 'level', x_m: 99999 }, { tool: 'orl', a_m: 10, b_m: 900 }] } });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(jobs.length, 1, 'one job for the batch');
      assert.match(jobs[0].sha, /^[0-9a-f]{64}$/);
      assert.ok(id === jobs[0].sha.slice(0, 16), "the job names the sha256 of the entry this key read");
      assert.equal(jobs[0].units, 'ft');
      assert.notEqual(jobs[0].owner, '');
      const j0 = jobs[0].job;
      assert.ok(j0.op === 'measure', 'a measure job');
      assert.deepEqual(j0.calls.map((c) => c.tool), ['level', 'orl'], 'only the calls that passed the checks');
      assert.deepEqual(ok.json().results.map((r: { tool: string; error?: unknown }) => [r.tool, !!r.error]), [['level', false], ['level', true], ['orl', false]]);
    } finally {
      await app.close();
    }
  });
});

// ───────────────────────────── settings ─────────────────────────────

describe('measure pool: settings', () => {
  it('derived from ANALYZE_* (no settings of its own), in jobs of one tool, with the timeout well above the work budget of one tool', () => {
    const c = testConfig({ ANALYZE_WORKERS: '3', ANALYZE_QUEUE: '7', ANALYZE_PER_KEY: '5', ANALYZE_TIMEOUT_MS: '4000' });
    assert.deepEqual(c.measure, { workers: 3, timeoutMs: MEASURE_TIMEOUT_MS, deadlineMs: MEASURE_TIMEOUT_MS * 7, queue: 21, perKey: 25, runningPerKey: 2, fairBy: 'owner', work: { ...MEASURE_WORK } });
    // a job's worst honest case: the largest tool budget, 1 unit = about 1 ns on the reference laptop
    const worstMs = Math.max(...Object.values(MEASURE_LIMITS.toolBudget)) / 1e6;
    assert.equal(worstMs, 1400);
    // measured on a loaded machine: 2.15 s for the heaviest tool with both workers busy; twice as slow is 4.3 s
    assert.ok(MEASURE_TIMEOUT_MS >= 1.6 * 2 * 2150 && MEASURE_TIMEOUT_MS >= 4.5 * worstMs, `MEASURE_TIMEOUT_MS ${MEASURE_TIMEOUT_MS} leaves room over ${worstMs} ms`);
    // with the defaults the longest measurement request (7 s x (48 / 2 + 1) = 175 s) is under the longest ask (180 s): nothing moves
    const d = testConfig();
    assert.deepEqual([d.measure.queue, d.measure.perKey], [48, 20]);
    assert.equal(d.longestRequestMs, 180_000);
    assert.equal(MEASURE_TIMEOUT_MS * (Math.ceil(d.measure.queue / d.measure.workers) + 1), 175_000);
    assert.equal(d.measure.deadlineMs + d.measure.timeoutMs, 175_000, 'the deadline plus one tool is the longest request');
    // two keys at their cap (one job running each) leave room in the queue for a third key's full request
    assert.ok(2 * (d.measure.perKey! - 1) + 8 <= d.measure.queue);
  });

  it('the longest request is a measurement when its queue is the longer wait', () => {
    // 4 workers, 40 waiting: an ask is 90 s + 10 s x 11 = 200 s, a measurement 7 s x (120 / 4 + 1) = 217 s
    const c = testConfig({ ANALYZE_QUEUE: '40', ANALYZE_WORKERS: '4' });
    assert.equal(c.longestRequestMs, 217_000);
    assert.equal(c.shutdownDeadlineMs, 237_000);
    assert.equal(c.http.connectionTimeoutMs, 247_000);
    assert.throws(() => testConfig({ ANALYZE_QUEUE: '40', ANALYZE_WORKERS: '4', CONNECTION_TIMEOUT_MS: '210000' }), /a measurement can wait and run longer, 217000 ms/);
  });
});

describe('measure pool: no-key modes and the work budget, by auth mode', () => {
  it("with keys or sign-in the per-key caps stand; in the no-key modes (one owner, anon) the caps are the pool's and there is no work budget", () => {
    for (const env of [{}, { AUTH_MODE: 'apikey' }] as Array<Record<string, string>>) {
      const c = testConfig({ ...env, ANALYZE_WORKERS: '2', ANALYZE_QUEUE: '16', ANALYZE_PER_KEY: '4' });
      assert.deepEqual({ perKey: c.measure.perKey, running: c.measure.runningPerKey, fairBy: c.measure.fairBy, work: c.measure.work }, { perKey: 20, running: 1, fairBy: 'owner', work: { ...MEASURE_WORK } });
    }
    for (const env of [{ AUTH_MODE: 'local' }, { AUTH_MODE: 'lan', LAN_HOSTS: 'pve6.lan' }] as Array<Record<string, string>>) {
      const c = testConfig({ ...env, ANALYZE_WORKERS: '2', ANALYZE_QUEUE: '16', ANALYZE_PER_KEY: '4' });
      assert.deepEqual({ perKey: c.measure.perKey, running: c.measure.runningPerKey, fairBy: c.measure.fairBy, work: c.measure.work }, { perKey: null, running: 2, fairBy: 'request', work: null }, env.AUTH_MODE);
    }
    // a local process (the CLI, the stdio MCP server) is one person too
    const local = loadConfig({ ANALYZE_WORKERS: '2', LOG_LEVEL: 'silent' }, { local: true });
    assert.deepEqual({ perKey: local.measure.perKey, running: local.measure.runningPerKey, fairBy: local.measure.fairBy, work: local.measure.work }, { perKey: null, running: 2, fairBy: 'request', work: null });
  });

  it('with the no-key caps one owner runs on every worker and queues up to the queue, then gets 503 measure_busy, not 429', async () => {
    const p = new MeasurePool({ size: 2, timeoutMs: 5000, queue: 3, runningPerOwner: 2, fairBy: 'request', workerFactory: scripted });
    try {
      const jobs = Array.from({ length: 5 }, (_, i) => p.run(TINY, 'anon' + i, jobOf(200), { units: 'm', owner: 'anon' }));
      await sleep(100);
      assert.deepEqual(p.stats(), { workers: 2, busy: 2, waiting: 3 }, 'both workers run the one owner, three wait');
      await assert.rejects(p.run(TINY, 'sixth', jobOf(), { units: 'm', owner: 'anon' }), code('measure_busy', 503));
      assert.deepEqual((await Promise.all(jobs)).map(who), ['anon0', 'anon1', 'anon2', 'anon3', 'anon4']);
    } finally {
      await p.close();
    }
  });

  it('a request is let in while the key has work left, whatever it may cost, and pays what its tools counted; a spent key waits until it is above zero', async () => {
    let t = 1_000_000;
    const heavy = (spend: number): SampleJob => ({ op: 'measure', neighbors: [], calls: Array.from({ length: 8 }, () => ({ tool: 'splice', x_m: 0, spend }) as never) });
    const p = new MeasurePool({ size: 2, timeoutMs: 600, queue: 16, perOwner: 16, work: { perMinUnits: 6e9, burstUnits: 20e9 }, workerFactory: scripted, now: () => t });
    try {
      await p.run(TINY, 'a', heavy(1.4e9), { units: 'm', owner: 'atk' });
      assert.equal(p.workLeft('atk'), 20e9 - 11.2e9);
      // 8.8 G left: a second heavy request still starts (its most would be 12.9 G) and takes the key below zero
      await p.run(TINY, 'b', heavy(1.4e9), { units: 'm', owner: 'atk' });
      assert.equal(p.workLeft('atk'), 8.8e9 - 11.2e9);
      // below zero: refused with the wait until it is above zero again (2.4 G at 6 G a minute: 25 s)
      await assert.rejects(p.run(TINY, 'c', heavy(0), { units: 'm', owner: 'atk' }), (e: Error & { code?: string; status?: number; retryAfterS?: number }) => e.status === 429 && e.code === 'rate_limited' && e.retryAfterS === 25 && /Retry after 25 s/.test(e.message));
      assert.equal(p.workLeft('atk'), -2.4e9, 'a refused request costs nothing');
      // another key is not touched
      assert.equal(who(await p.run(TINY, 'other', heavy(1e5), { units: 'm', owner: 'someone' })), 'other');
      t += 25_000;
      // a little above zero: a readout that counts 10 M is let in (the old rule wanted 6.1 G free for it)
      assert.ok(p.workLeft('atk')! > 0 && p.workLeft('atk')! < 6.1e9);
      assert.equal(who(await p.run(TINY, 'cheap', { op: 'measure', neighbors: [], calls: [{ tool: 'splice', x_m: 0, spend: 10e6 } as never] }, { units: 'm', owner: 'atk' })), 'cheap');
      // a tool stopped at the timeout costs its whole tool budget (its work is unknown)
      const before = p.workLeft('atk')!;
      assert.match(errOf(await p.run(TINY, 'hang', { op: 'measure', neighbors: [], calls: [{ tool: 'level', x_m: 0 }] }, { units: 'm', owner: 'atk' })), /^422 measure_timeout/);
      assert.ok(Math.abs(p.workLeft('atk')! - (before - Math.ceil(MEASURE_LIMITS.toolBudget.level * 1.15))) < 1e6);
    } finally {
      await p.close();
    }
  });

  it('the work budget: completed readouts on the worst example5 distribution meet no 429 for 30 minutes every 1.5 s and 3 minutes every 1 s; one key flooding gets two thirds of a worker, sustained', () => {
    // example5, the page's 5 tools with the trace's events as neighbours, A uniform over 5 to 55 % of the last event and B
    // over 60 to 95 % (the reviewer's e5.mts, in process): median 948 M, at most 1,035 M; A anywhere with B at the end: at
    // most 1,074 M. Every readout here is the worst, 1,074 M. A key is refused only once its bucket is at or below zero.
    const minutesUntilRefused = (paceS: number, cap: number) => {
      let left: number = MEASURE_WORK.burstUnits;
      for (let i = 0; i * paceS < cap * 60; i++) {
        left = Math.min(MEASURE_WORK.burstUnits, left + (MEASURE_WORK.perMinUnits * paceS) / 60);
        if (left <= 0) return (i * paceS) / 60;
        left -= 1_074e6;
      }
      return Infinity;
    };
    assert.ok(minutesUntilRefused(1.5, 30) > 30, 'a readout every 1.5 s for 30 minutes');
    const everySecond = minutesUntilRefused(1, 30);
    assert.ok(everySecond >= 3 && everySecond < 6, `a readout every second lasts ${everySecond.toFixed(1)} minutes`);
    // the flood: 8 heavy tools a request (11,200 M), let in whenever the key is above zero, each tool charged as it ends,
    // at most perOwner (20) tools in flight: once its saved work and an overdraft of at most 20 tools, then the refill
    const overdraft = 20 * Math.ceil(MEASURE_LIMITS.toolBudget.splice * 1.15);
    assert.equal(Math.round((MEASURE_WORK.burstUnits + overdraft) / 1e9), 152);
    const hour = MEASURE_WORK.burstUnits + overdraft + 60 * MEASURE_WORK.perMinUnits;
    assert.ok(hour / 3600e9 < 0.72, `${(hour / 3600e9).toFixed(2)} of a worker over an hour`);
    assert.ok(MEASURE_WORK.perMinUnits / 60e9 <= 2 / 3, 'at most two thirds of one worker per key, sustained');
  });

  it('the overdraft is at most perOwner tools: twelve clients of one key flooding 8-tool requests from just above zero never take it further below', async () => {
    const TOOL = Math.ceil(MEASURE_LIMITS.toolBudget.splice * 1.15);
    const fake = () => {
      const w = new EventEmitter() as EventEmitter & Record<string, unknown>;
      w.postMessage = (m: { id: number }) => setTimeout(() => w.emit('message', { id: m.id, ok: true, out: { op: 'measure', outcomes: [{ ok: true, value: {}, units: TOOL }] } }), 10);
      w.ref = w.unref = () => undefined;
      w.terminate = () => Promise.resolve(0);
      return w as unknown as Worker;
    };
    const p = new MeasurePool({ size: 2, timeoutMs: 500, queue: 48, perOwner: 20, work: { perMinUnits: 1, burstUnits: 1e6 }, workerFactory: fake });
    let stop = false, lowest = Infinity;
    try {
      const full = { op: 'measure', neighbors: [], calls: Array.from({ length: 8 }, () => ({ tool: 'splice', x_m: 1 })) } as SampleJob;
      const one = { op: 'measure', neighbors: [], calls: [{ tool: 'splice', x_m: 1 }] } as SampleJob;
      const clients = Array.from({ length: 12 }, (_, i) => (async () => {
        for (let k = 0; !stop; k++) {
          await p.run(TINY, 's', (i + k) % 2 ? full : one, { units: 'm', owner: 'a' }).catch(() => sleep(1));
          lowest = Math.min(lowest, p.workLeft('a')!);
        }
      })());
      await sleep(800);
      stop = true;
      await Promise.all(clients);
      lowest = Math.min(lowest, p.workLeft('a')!);
      assert.ok(lowest < 0, 'the flood went below zero');
      assert.ok(-lowest <= 20 * TOOL + 1e6, `the overdraft reached ${(-lowest / TOOL).toFixed(1)} tools (at most 20)`);
    } finally {
      stop = true;
      await p.close();
    }
  });

  it('the HTTP answer to a spent work budget is 429 rate_limited with the Retry-After it names', async () => {
    const deps: Deps = {
      ...fakeDeps(),
      sampleJob: async () => {
        throw new RetryLaterError(429, 'rate_limited', 'This key has used its share of the measuring for now. Retry after 17 s.', 17);
      },
    };
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps, logger: false });
    try {
      const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from(fakeSor()) });
      const r = await app.inject({ method: 'POST', url: `/v1/traces/${up.json().id}/measure`, headers: { authorization: `Bearer ${KEY}` }, payload: { tool: 'level', x_m: 100 } });
      assert.equal(r.statusCode, 429);
      assert.equal(r.json().error.code, 'rate_limited');
      assert.equal(r.headers['retry-after'], '17');
    } finally {
      await app.close();
    }
  });
});

describe('measure pool: only the samples cross the thread', () => {
  const big = (commentLen: number, eventComment: number, tag: string) => {
    const n = 20000, y = new Float64Array(n);
    for (let i = 0; i < n; i++) y[i] = -0.00035 * i;
    return writeSor({
      general: { cableId: 'C' + tag, comment: 'A'.repeat(commentLen) }, wavelengthNm: 1310, pulseNs: 100, groupIndex: 1.468, backscatterCoefDb: -79, spacingM: 1, samplesDb: y,
      events: Array.from({ length: 40 }, (_, k) => ({ distanceM: 400 * (k + 1), spliceLossDb: 0.1, reflectanceDb: null, slopeDbPerKm: 0.35, isEnd: false, kind: 'nonreflective' as const, comment: 'E'.repeat(eventComment) })),
    });
  };
  /** every string in a value (keys aside) */
  const strings = (v: unknown, out: string[] = []): string[] => {
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object' && !ArrayBuffer.isView(v)) for (const x of Object.values(v)) strings(x, out);
    return out;
  };

  it('samplesOf keeps the numbers the measurements read and no text; measured on it, every tool answers as on the whole file', () => {
    const sor = parseSor(big(100_000, 1000, 'x'));
    const s = samplesOf(sor);
    assert.deepEqual(strings(s), [], 'no string from the file');
    // the parsed file has the text: the header comment as far as the parser keeps it (MAX_HEADER_TEXT_BYTES), every event comment whole
    assert.ok(strings(sor).some((x) => x.length === MAX_HEADER_TEXT_BYTES), 'the file itself has the header text');
    assert.ok(strings(sor).filter((x) => x.length === 1000).length >= 40, 'and the event comments');
    assert.equal(s.data.samplesDb, sor.data.samplesDb, 'the sample array is shared, not copied');
    assert.deepEqual(Object.keys(s).sort(), ['data', 'events', 'fixed', 'general']);
    assert.ok(sorCacheBytes(s) < sor.data.samplesDb.byteLength + 8192, 'its cache size is about its samples');
    // a view over a larger buffer is copied out, so a clone carries the samples alone
    const wide = new Float32Array(1_000_000);
    const view = samplesOf({ ...sor, data: { ...sor.data, samplesDb: wide.subarray(10, 20010) } });
    assert.equal(view.data.samplesDb.buffer.byteLength, 20000 * 4);
    for (const f of FILES) {
      const full = parseSor(new Uint8Array(readFileSync(DIR + f)));
      const top = Math.max(...full.events.map((e) => e.distanceM));
      const job: SampleJob = {
        op: 'measure', neighbors: [top * 0.3],
        calls: [{ tool: 'level', x_m: top * 0.4 }, { tool: 'splice', x_m: top * 0.4 }, { tool: 'reflectance', x_m: top * 0.5 }, { tool: 'event', x_m: top * 0.6 }, { tool: 'two_point', a_m: top * 0.1, b_m: top * 0.9 }, { tool: 'section', a_m: top * 0.1, b_m: top * 0.9, allow_events: true }, { tool: 'orl', a_m: 0, b_m: top }],
      };
      for (const units of ['m', 'ft'] as const) assert.equal(J(withUnits(units, () => runSampleJob(samplesOf(full), job))), J(withUnits(units, () => runSampleJob(full, job))), `${f} in ${units}`);
    }
  });

  it('files with 19 MB of comment or 18 MB of event comments send only their samples; the worker never runs out of memory and is never replaced', async () => {
    const TSX_BOOT = "const { workerData } = require('node:worker_threads'); import('tsx/esm/api').then((api) => { api.register(); return import(workerData.url); });";
    let spawned = 0, biggest = 0;
    const posted: string[][] = [];
    const p = new MeasurePool({
      size: 1, timeoutMs: 20000, queue: 16, perOwner: 100,
      workerFactory: () => {
        spawned++;
        // the caps the pool gives its own workers
        const w = new Worker(TSX_BOOT, { eval: true, workerData: { url: new URL('../src/tools/measure-worker.ts', import.meta.url).href, cache: MEASURE_CACHE }, resourceLimits: { maxOldGenerationSizeMb: MEASURE_WORKER_HEAP.oldMb, maxYoungGenerationSizeMb: MEASURE_WORKER_HEAP.youngMb } });
        const send = w.postMessage.bind(w);
        w.postMessage = (m: { sor?: { data: { samplesDb: Float32Array } } }) => {
          if (m.sor) {
            posted.push(strings(m.sor));
            biggest = Math.max(biggest, m.sor.data.samplesDb.byteLength);
          }
          send(m);
        };
        return w;
      },
    });
    try {
      const job: SampleJob = { op: 'measure', neighbors: [400, 800], calls: [{ tool: 'level', x_m: 1000 }] };
      for (const [label, c, e] of [['19 MB comment', 19_000_000, 10], ['40 events x 450 KB', 10, 450_000]] as const) {
        for (let r = 0; r < 3; r++) {
          const bytes = big(c, e, label + r);
          const out = await p.run(parseSor(bytes), createHash('sha256').update(bytes).digest('hex'), job, { units: 'm', owner: 'k1' });
          assert.ok(out.outcomes[0].ok, `${label} #${r}`);
        }
      }
      assert.equal(posted.length, 6, 'six traces, six sends');
      assert.deepEqual(posted.flat(), [], 'no file text was posted');
      assert.equal(biggest, 20000 * 4, 'what crossed was the samples');
      assert.equal(spawned, 1, 'one worker throughout: none ran out of memory');
    } finally {
      await p.close();
    }
  });
});
