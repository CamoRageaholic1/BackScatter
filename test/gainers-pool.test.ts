/**
 * The measurements on the samples that used to run on the main thread (whole-branch audit, tools finding 1) now run as
 * measure jobs: the possible-gainer readings of a fault answer (a `gainers` job), a hand-added event (measured before
 * the write) and the second opinion's losses (a measure job, in test/review*.test.ts). Here: the gainers job gives the
 * same readings in a worker as in process on every vendor file; a gainers job stopped in its worker makes the answer say
 * what was not read, at low confidence; a refusal of the pool fails the answer; and a hand-added event whose trace changed
 * while it was measured is measured again on what is there, or refused after three changes, never written from a stale
 * measurement. (The event-loop bound on the crafted file is in test/measure-limits.test.ts.)
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MEASURE_TIMEOUT_MS } from '../src/config.js';
import { measureEventAt } from '../src/measure/measure.js';
import { parseSor } from '../src/sor/parse.js';
import { describeEvent } from '../src/tools/finding.js';
import { runSampleJob, type AnyJob, type GainersJob } from '../src/tools/measure-job.js';
import { MeasurePool } from '../src/tools/measure-pool.js';
import { analyzeBytes, ServiceError, viewOf } from '../src/tools/service.js';
import type { Deps, ServiceCtx } from '../src/tools/types.js';
import { addManualEvent } from '../src/tools/workbench.js';
import { analyzeTrace, pickFaultEvent } from '../src/trace/analyze.js';
import { testCtx } from './service-doubles.js';

const DIR = fileURLToPath(new URL('./fixtures/sor/', import.meta.url));
const FILES = readdirSync(DIR).filter((f) => f.endsWith('.sor')).sort();
const GAINER_FILE = 'example4-exfo-ftb4ftbx730c-mfdgainer-1550nm.sor';
const real: Deps = { parseSor, analyzeTrace, pickFaultEvent };
const pool = new MeasurePool({ size: 2, timeoutMs: MEASURE_TIMEOUT_MS, queue: 48, perOwner: 20 });
after(() => pool.close());

const bytesOf = (f: string) => new Uint8Array(readFileSync(DIR + f));

describe('possible gainers as a measure job', () => {
  it('reads the same in a measure worker as in process on every vendor file, at every event', async () => {
    for (const f of FILES) {
      const sor = parseSor(bytesOf(f));
      const t = analyzeTrace(sor, { fileName: f });
      const job: GainersJob = { op: 'gainers', neighbors: t.events.filter((e) => e.type !== 'front').map((e) => e.xM), xs: t.events.filter((e) => e.type !== 'front' && e.xM > 0).map((e) => e.xM) };
      const inProcess = runSampleJob(sor, job);
      const viaPool = await pool.run(sor, f.padEnd(64, '0').slice(0, 64), job, { units: 'm', owner: 'gainers' });
      assert.equal(JSON.stringify(viaPool), JSON.stringify(inProcess), f);
      assert.equal(inProcess.readings.length, job.xs.length, f);
      assert.ok(inProcess.readings.every((r) => r.ok || !r.unread), `${f}: an honest file reads every position under the ceiling`);
    }
  });

  it('describe_event on a loss past a gainer: the same answer through the pool as in process', async () => {
    const local = testCtx({}, real);
    const { stored } = await analyzeBytes(local, bytesOf(GAINER_FILE), GAINER_FILE);
    const pooled: ServiceCtx = { ...local, deps: { ...real, sampleJob: (sor, sha, job, info) => pool.run(sor, sha, job, info) } };
    const a = await describeEvent(local, { traceId: stored.id, eventId: 'sor-4' });
    const b = await describeEvent(pooled, { traceId: stored.id, eventId: 'sor-4' });
    assert.ok(a.warnings.some((w) => /^Possible gainer at /.test(w)), a.warnings.join(' | '));
    assert.equal(a.confidence, 'low');
    const strip = (x: typeof a) => JSON.stringify({ ...x, stored: undefined });
    assert.equal(strip(b), strip(a));
  });

  it('a gainers job stopped in its worker (timeout) is said in the answer at low confidence; a refusal of the pool fails the answer', async () => {
    const local = testCtx({}, real);
    const { stored } = await analyzeBytes(local, bytesOf(GAINER_FILE), GAINER_FILE);
    const seen: AnyJob[] = [];
    const stopped: ServiceCtx = { ...local, deps: { ...real, sampleJob: async (_s, _h, job) => { seen.push(job); throw new ServiceError(422, 'measure_timeout', 'The measurement took longer than 7 s on this trace and was stopped.'); } } };
    const f = await describeEvent(stopped, { traceId: stored.id, eventId: 'sor-4' });
    assert.deepEqual(seen.map((j) => j.op), ['gainers'], 'one gainers job');
    assert.ok(f.warnings.some((w) => /^The possible-gainer check read 0 of the 1 events that read as a gain up to this pick and stopped at the measuring work limit/.test(w)), f.warnings.join(' | '));
    assert.ok(!f.warnings.some((w) => /^Possible gainer at /.test(w)), 'nothing read, nothing flagged');
    assert.equal(f.confidence, 'low');
    for (const e of [new ServiceError(503, 'measure_busy', 'Too many measurements are running right now. Retry in a few seconds.'), new ServiceError(429, 'rate_limited', 'This key has used its share of the measuring for now.')]) {
      const refused: ServiceCtx = { ...local, deps: { ...real, sampleJob: async () => { throw e; } } };
      await assert.rejects(describeEvent(refused, { traceId: stored.id, eventId: 'sor-4' }), (x: Error) => x === e);
    }
    // the end of the fiber is found by where the light stops: no gainers job at all
    seen.length = 0;
    await describeEvent(stopped, { traceId: stored.id, eventId: 'end' });
    assert.equal(seen.length, 0);
  });
});

describe('a hand-added event is measured before its write', () => {
  it('measures in the pool, then writes; a change in between is measured again on what is there, and three changes are refused (409 trace_changed) with nothing written', async () => {
    const local = testCtx({}, real);
    const { stored } = await analyzeBytes(local, bytesOf(GAINER_FILE), GAINER_FILE);
    const x = 1000;
    // 1. plain: the event is the measurement on the entry, through the pool
    let calls = 0;
    const pooled: ServiceCtx = { ...local, deps: { ...real, sampleJob: (sor, sha, job, info) => (calls++, pool.run(sor, sha, job, info)) } };
    const one = await addManualEvent(pooled, stored.id, x);
    assert.equal(calls, 1);
    assert.equal(one.event.id, 'man-1');
    const neighbors = (v: ReturnType<typeof viewOf>) => v.trace.events.filter((e) => e.type !== 'front').map((e) => e.xM);
    const direct = measureEventAt(stored.sor, x, { neighbors: neighbors(stored) });
    assert.equal(one.event.xM, direct.xM);
    assert.equal(one.event.lossDb, Math.round(direct.lossDb! * 1000) / 1000);
    // 2. another event is added while this one is measured: its neighbors moved, so it is measured again
    let raced = false;
    const racing: ServiceCtx = {
      ...local,
      deps: {
        ...real,
        sampleJob: async (sor, sha, job, info) => {
          if (!raced) {
            raced = true;
            await addManualEvent(local, stored.id, 2000);
          }
          return pool.run(sor, sha, job, info);
        },
      },
    };
    const two = await addManualEvent(racing, stored.id, x + 50);
    assert.equal(two.event.id, 'man-3', 'numbered after the one added meanwhile');
    const now = viewOf((await local.repo.get(local.principal, stored.id))!);
    const before = now.trace.events.filter((e) => e.id !== 'man-3' && e.type !== 'front').map((e) => e.xM);
    const again = measureEventAt(stored.sor, x + 50, { neighbors: before });
    assert.equal(two.event.lossDb, Math.round(again.lossDb! * 1000) / 1000, 'measured with the neighbors that are there now');
    // 3. a change during every measurement: refused, nothing written
    let n = 0;
    const always: ServiceCtx = { ...local, deps: { ...real, sampleJob: async (sor, sha, job, info) => { await addManualEvent(local, stored.id, 2500 + 10 * n++); return pool.run(sor, sha, job, info); } } };
    const count = (await local.repo.get(local.principal, stored.id))!.added!.length;
    await assert.rejects(addManualEvent(always, stored.id, x + 100), (e: Error) => e instanceof ServiceError && e.status === 409 && e.code === 'trace_changed');
    const after3 = (await local.repo.get(local.principal, stored.id))!.added!;
    assert.equal(after3.length, count + 3, 'only the three changes made meanwhile were written');
    assert.ok(!after3.some((r) => Math.abs(r.xM - (x + 100)) < 5), 'the refused event was not written');
  });
});
