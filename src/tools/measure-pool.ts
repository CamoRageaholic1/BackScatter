/**
 * The worker pool for jobs on a stored trace's samples (measure-job.ts: the cursor measurements), on the shared mechanics
 * in worker-pool.ts. A pool of its own, apart from the analysis pool, so a burst of uploads cannot hold back measurements
 * and a burst of measurements cannot hold back uploads.
 *
 * Limits (the service derives them from the analysis settings, src/config.ts `measure`):
 *  - `size` workers, `queue` requests waiting, `perOwner` requests in flight per owner (429 beyond), and one owner runs at
 *    most `size - 1` jobs at once (at least 1), so with two or more workers one owner cannot hold every worker;
 *  - a hard timeout per job (`timeoutMs`): the worker is terminated and replaced, the request gets 422 measure_timeout;
 *  - each worker's heap is capped (MEASURE_WORKER_HEAP) and its sample cache holds at most MEASURE_CACHE.
 * The work budget inside each measurement (src/measure/measure.ts, MEASURE_LIMITS) still applies in the worker: it is what
 * keeps an honest request well under the timeout; the timeout is the backstop for what the budget does not count.
 */
import type { Worker } from 'node:worker_threads';
import type { SorFile } from '../contract.js';
import type { Units } from '../units.js';
import { MEASURE_CACHE, sorFingerprint, type SampleJob, type SampleJobOut } from './measure-job.js';
import { cleanText } from './sanitize.js';
import { ServiceError } from './service.js';
import { WorkerPool } from './worker-pool.js';

/**
 * Heap caps per measure worker, MB. Measured peak of the V8 heap in a measure worker (run from source, the tsx loader
 * included): 26 MB for 8 heavy measurements on the largest trace the parser accepts (1,048,576 samples), 17 MB on the
 * largest vendor sample file. The samples themselves are outside the V8 heap (array buffers) and are bounded by the cache
 * (MEASURE_CACHE). A worker that runs out of heap is replaced and its request gets 422 measure_failed.
 */
export const MEASURE_WORKER_HEAP = Object.freeze({ oldMb: 64, youngMb: 16 });

export interface MeasurePoolOptions {
  size: number;
  timeoutMs: number;
  queue: number;
  /** most requests one owner may have running or waiting */
  perOwner?: number;
  /** most jobs one owner may have running at once (default: size - 1, at least 1) */
  runningPerOwner?: number;
  /** the sample cache per worker */
  cache?: { maxBytes: number; maxEntries: number };
  /** test hook: build a worker (default: measure-worker next to this module) */
  workerFactory?: () => Worker;
}

interface Reply {
  need?: string;
  ok?: boolean;
  out?: SampleJobOut;
  message?: string;
}

export class MeasurePool {
  private pool: WorkerPool<SampleJobOut>;

  constructor(o: MeasurePoolOptions) {
    this.pool = new WorkerPool<SampleJobOut>({
      size: o.size,
      timeoutMs: o.timeoutMs,
      queue: o.queue,
      perOwner: o.perOwner,
      runningPerOwner: o.runningPerOwner ?? Math.max(1, o.size - 1),
      maxHeapMb: MEASURE_WORKER_HEAP.oldMb,
      maxYoungMb: MEASURE_WORKER_HEAP.youngMb,
      worker: 'measure-worker',
      workerData: { cache: { ...(o.cache ?? MEASURE_CACHE) } },
      workerFactory: o.workerFactory,
      errors: {
        timeout: (ms) => new ServiceError(422, 'measure_timeout', `The measurement took longer than ${Math.round(ms / 1000)} s on this trace and was stopped. Place the windows by hand, or measure a coarser trace.`),
        stopped: (err) => new ServiceError(422, 'measure_failed', err ? 'The measurement stopped on this trace (' + cleanText(err.message, 120) + ').' : 'The measurement stopped on this trace.'),
        tooMany: (mine, limit) => new ServiceError(429, 'too_many_measurements', `This key already has ${mine} measurement request(s) running or waiting (limit ${limit}). Wait for them to finish.`),
        busy: () => new ServiceError(503, 'measure_busy', 'Too many measurements are running right now. Retry in a few seconds.'),
      },
    });
  }

  /**
   * Run `job` on `sor` (the parsed file of the entry the caller read, after its owner check) in a worker. The samples are
   * cloned to the worker only when its cache does not already hold this sha256's.
   */
  run(sor: SorFile, sha256: string, job: SampleJob, info: { owner?: string; units: Units }): Promise<SampleJobOut> {
    return this.pool.run(info.owner ?? 'local', () => ({
      message: { op: 'job', sha256, fp: sorFingerprint(sor), units: info.units, job },
      reply: (raw) => {
        const m = raw as Reply;
        if (m.need === 'sor') return { post: { sor } };
        if (m.ok && m.out && m.out.op === job.op) return { done: m.out };
        return { fail: new Error('The measurement could not be run: ' + cleanText(m.message ?? 'no result', 200)) };
      },
    }));
  }

  stats(): { workers: number; busy: number; waiting: number } {
    return this.pool.stats();
  }

  close(): Promise<void> {
    return this.pool.close();
  }
}
