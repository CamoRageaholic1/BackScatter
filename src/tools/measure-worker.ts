/**
 * Worker thread: jobs on a trace's samples (measure-job.ts), off the main thread, so a measurement that spends its whole
 * work budget does not hold every other request. The pool (measure-pool.ts, on worker-pool.ts) enforces the time and
 * memory limits and sends one job at a time.
 *
 * Conversation per job (every message carries the job id):
 *   pool -> { op: 'job', sha256, fp, units, job }
 *   worker -> { need: 'sor' }          when its cache does not hold these samples
 *   pool -> { sor }                    the samples (samplesOf: numbers only, no file text) of the entry the main thread read
 *   worker -> { ok: true, out }        or { ok: false, message } for a job it could not run at all
 * A measurement's own error is part of `out` (data), never a failed job.
 */
import { parentPort, workerData } from 'node:worker_threads';
import type { MeasureSor } from '../measure/measure.js';
import { isUnits, withUnits } from '../units.js';
import { MEASURE_CACHE, runSampleJob, SampleCache, sorFingerprint, type SampleJob } from './measure-job.js';

interface JobMsg {
  id: number;
  op: 'job';
  sha256: string;
  fp: string;
  units: string;
  job: SampleJob;
}

const limits = (workerData as { cache?: { maxBytes?: number; maxEntries?: number } } | null)?.cache;
const cache = new SampleCache({ maxBytes: limits?.maxBytes ?? MEASURE_CACHE.maxBytes, maxEntries: limits?.maxEntries ?? MEASURE_CACHE.maxEntries });
/** the job waiting for its samples (the pool sends one job at a time) */
let waiting: JobMsg | null = null;

const msg = (err: unknown) => String((err as Error)?.message ?? err).slice(0, 300);

function run(m: JobMsg, sor: MeasureSor): void {
  try {
    const units = isUnits(m.units) ? m.units : 'm';
    const out = withUnits(units, () => runSampleJob(sor, m.job));
    parentPort!.postMessage({ id: m.id, ok: true, out });
  } catch (err) {
    parentPort!.postMessage({ id: m.id, ok: false, message: msg(err) });
  }
}

parentPort?.on('message', (m: { id: number; op?: string; sor?: MeasureSor } & Partial<JobMsg>) => {
  if (m.op === 'job') {
    const job = m as JobMsg;
    const sor = cache.get(job.sha256, job.fp);
    if (sor) return run(job, sor);
    waiting = job;
    parentPort!.postMessage({ id: job.id, need: 'sor' });
    return;
  }
  if (m.sor && waiting && waiting.id === m.id) {
    const job = waiting;
    waiting = null;
    cache.put(job.sha256, sorFingerprint(m.sor), m.sor);
    return run(job, m.sor);
  }
  parentPort!.postMessage({ id: m.id, ok: false, message: 'unexpected message' });
});
