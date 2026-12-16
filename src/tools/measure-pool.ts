/**
 * The worker pool for jobs on a stored trace's samples (measure-job.ts: the cursor measurements, the possible-gainer readings), on the shared mechanics
 * in worker-pool.ts. A pool of its own, apart from the analysis pool, so a burst of uploads cannot hold back measurements
 * and a burst of measurements cannot hold back uploads.
 *
 * The unit of work is one tool: a request of 8 measurements is 8 jobs, queued together (all or none) and served
 * round-robin with every other owner's jobs, so another key waits for a tool or two, never for a whole batch, and a tool
 * stopped at the timeout loses its own result only (an error entry, as when a measurement fails; the others answer as
 * before). The results come back in the request's order. A gainers job (the possible-gainer readings of a fault answer)
 * is one job: its readings share one ceiling of work (measure-job.ts, GAINER_JOB_UNITS) under the same timeout, and a
 * job stopped there is the caller's to report (finding.ts says the check is incomplete).
 *
 * Limits (the service derives them from the analysis settings and the auth mode, src/config.ts `measure`):
 *  - `size` workers, `queue` jobs waiting (503 measure_busy beyond), `perOwner` jobs in flight per owner (429
 *    too_many_measurements beyond), and `runningPerOwner` jobs running per owner (with keys or sign-in: size - 1, at least
 *    1, so with two or more workers one owner cannot hold every worker);
 *  - `fairBy`: whose turn the round-robin keeps. 'owner' (keys, sign-in): each key or account. 'request' (the no-key
 *    modes, where everyone is the one owner anon): each request, so a light request on a home network is served between
 *    the tools of a heavy one, not after them, and nobody is refused for another person's request;
 *  - a work budget per owner (`work`, in the measurements' own work units, about a nanosecond each on a 2024 laptop): a
 *    request is let in while the key has work left and each tool pays what it counted, so what a key spends follows the
 *    work done (429 rate_limited with Retry-After while it is spent);
 *  - a deadline per request (`deadlineMs`): its tools not started by then leave the queue as measure_busy entries, so no
 *    request lasts longer than deadlineMs + timeoutMs however many owners take turns between its tools; the tools not
 *    started of a request whose client has gone (`info.signal`) leave the queue at once;
 *  - a hard timeout per job (`timeoutMs`): the worker is terminated and replaced, the tool gets 422 measure_timeout;
 *  - each worker's heap is capped (MEASURE_WORKER_HEAP) and its sample cache holds at most MEASURE_CACHE.
 * The work budget inside each measurement (src/measure/measure.ts, MEASURE_LIMITS) still applies in the worker: it is what
 * keeps an honest tool well under the timeout; the timeout is the backstop for what that budget does not count.
 */
import type { Worker } from 'node:worker_threads';
import type { MeasureSor } from '../measure/measure.js';
import type { Units } from '../units.js';
import { jobMaxUnits, jobUnits, MEASURE_CACHE, samplesOf, sorFingerprint, thrownOf, type AnyJob, type AnyJobOut, type CallOutcome, type JobOutOf } from './measure-job.js';
import { cleanText } from './sanitize.js';
import { ServiceError } from './service.js';
import { WorkerPool } from './worker-pool.js';
import { withWorkerLog } from './analyze-pool.js';

/**
 * Heap caps per measure worker, MB. Measured peak of the V8 heap in a measure worker (run from source, the tsx loader
 * included): 26 MB for 8 heavy measurements on the largest trace the parser accepts (1,048,576 samples), 17 MB on the
 * largest vendor sample file. Outside the heap caps: the cached samples (bounded by MEASURE_CACHE), one trace's samples on
 * their way in (4 MB at most), and the working arrays of the one tool the worker runs, measured at most 68.5 MB (a section
 * over a whole 1,048,576-sample trace). About 185 MB a worker in all (docs/eks.md, "Memory budget"). A worker that runs
 * out of heap is replaced and its tool gets 422 measure_failed.
 */
export const MEASURE_WORKER_HEAP = Object.freeze({ oldMb: 64, youngMb: 16 });

/** A refusal that says when to come back: the HTTP layer sends `retryAfterS` as Retry-After. */
export class RetryLaterError extends ServiceError {
  constructor(status: number, code: string, message: string, readonly retryAfterS: number) {
    super(status, code, message);
  }
}

/**
 * Work units per owner, as a token bucket: `perMinUnits` come back each minute, at most `burstUnits` are kept. A request
 * is let in while the owner's bucket is above zero, whatever it may cost, and each tool takes what it really counted when
 * it ends, before its in-flight slot frees (its whole tool budget when it timed out or its worker died, the work being
 * unknown), so the bucket can go below zero by what is in flight, at most perOwner tools of at most one tool budget
 * each, and the owner then waits until it is back above zero. What a
 * key spends is the work done: an honest readout that counts 10 M is never refused because the bucket could not cover
 * the most it might have counted.
 */
export class WorkBudget {
  private buckets = new Map<string, { units: number; at: number }>();
  private lastSweep = 0;

  constructor(private readonly o: { perMinUnits: number; burstUnits: number }, private readonly now: () => number = () => Date.now()) {
    if (!(o.perMinUnits > 0 && o.burstUnits > 0)) throw new RangeError('work budget: perMinUnits and burstUnits must be positive');
  }

  private bucket(owner: string, t: number): { units: number; at: number } {
    let b = this.buckets.get(owner);
    if (!b) {
      b = { units: this.o.burstUnits, at: t };
      this.buckets.set(owner, b);
    }
    b.units = Math.min(this.o.burstUnits, b.units + ((t - b.at) * this.o.perMinUnits) / 60000);
    b.at = t;
    return b;
  }

  /** May `owner` start a request now: null when it may, else the seconds until its bucket is above zero again. */
  admit(owner: string): number | null {
    const t = this.now();
    if (t - this.lastSweep > 60000) this.sweep(t);
    const b = this.bucket(owner, t);
    if (b.units > 0) return null;
    return Math.max(1, Math.ceil(((1 - b.units) * 60) / this.o.perMinUnits));
  }

  /** A tool of `owner` counted `spent` units. */
  charge(owner: string, spent: number): void {
    const b = this.bucket(owner, this.now());
    b.units -= spent;
  }

  /** Units `owner` has now (for tests). */
  left(owner: string): number {
    return this.bucket(owner, this.now()).units;
  }

  /** Forget the owners whose buckets are full again: forgetting them gives nothing away. */
  private sweep(t: number): void {
    this.lastSweep = t;
    for (const [k, b] of this.buckets) if (b.units + ((t - b.at) * this.o.perMinUnits) / 60000 >= this.o.burstUnits) this.buckets.delete(k);
  }
}

export interface MeasurePoolOptions {
  size: number;
  timeoutMs: number;
  /** most jobs (tools) waiting */
  queue: number;
  /** most jobs (tools) one owner may have running or waiting (none when left out) */
  perOwner?: number;
  /** most jobs one owner may have running at once (default: size - 1, at least 1) */
  runningPerOwner?: number;
  /** whose turn the round-robin keeps: each owner (default), or each request (the no-key modes, one owner for everyone) */
  fairBy?: 'owner' | 'request';
  /**
   * how long a request's tools may wait for a worker: past it, the tools that have not started answer measure_busy as
   * entries (a running tool ends as it would, within `timeoutMs`), so no request lasts longer than deadlineMs + timeoutMs
   */
  deadlineMs?: number;
  /** the work budget per owner, in measure units (none when null or left out) */
  work?: { perMinUnits: number; burstUnits: number } | null;
  /** the sample cache per worker */
  cache?: { maxBytes: number; maxEntries: number };
  /** test hook: build a worker (default: measure-worker next to this module) */
  workerFactory?: () => Worker;
  /** test hook: the clock of the work budget */
  now?: () => number;
}

interface Reply {
  need?: string;
  ok?: boolean;
  out?: AnyJobOut;
  message?: string;
}

/** A job that ran in its worker and was stopped there: its work is unknown, so it costs its whole reservation. */
const RAN = new Set(['measure_timeout', 'measure_failed']);

/** One tool's job of a measure request (`calls` of one), or the whole job for any other kind. */
function partsOf(job: AnyJob): AnyJob[] {
  return job.op === 'measure' ? job.calls.map((c) => ({ op: 'measure', neighbors: job.neighbors, calls: [c] })) : [job];
}

export class MeasurePool {
  private pool: WorkerPool<AnyJobOut>;
  private work: WorkBudget | null;

  private fairBy: 'owner' | 'request';
  private deadlineMs: number | undefined;
  private requests = 0;

  constructor(o: MeasurePoolOptions) {
    this.work = o.work ? new WorkBudget(o.work, o.now) : null;
    this.fairBy = o.fairBy ?? 'owner';
    this.deadlineMs = o.deadlineMs;
    this.pool = new WorkerPool<AnyJobOut>({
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
        // a fixed message, as the analysis pool's (no internal text in a response); the error's name and code go to logFields
        stopped: (err) => withWorkerLog(new ServiceError(422, 'measure_failed', 'The measurement stopped on this trace.'), err),
        tooMany: (mine, limit) => new ServiceError(429, 'too_many_measurements', `This key already has ${mine} measurement(s) running or waiting (limit ${limit}, one per tool). Wait for them to finish.`),
        busy: () => new ServiceError(503, 'measure_busy', 'Too many measurements are running right now. Retry in a few seconds.'),
      },
    });
  }

  /**
   * Run `job` on `sor` (the parsed file of the entry the caller read, after its owner check) in the workers: a measure job
   * as one job per tool, all queued or none. Only samplesOf(sor) crosses the thread, and only to a worker whose cache does
   * not already hold this sha256's samples. A tool stopped at the timeout, or whose worker died, is that tool's error in
   * the outcomes (as a measurement's own error is; `measure()` throws it, `measureMany` makes it an entry); a refusal
   * (busy, the caps, the work budget) or the shutdown fails the whole call.
   */
  async run<J extends AnyJob>(sor: MeasureSor, sha256: string, job: J, info: { owner?: string; units: Units; signal?: AbortSignal; deadlineMs?: number }): Promise<JobOutOf<J>> {
    return (await this.runJob(sor, sha256, job, info)) as JobOutOf<J>;
  }

  private async runJob(sor: MeasureSor, sha256: string, job: AnyJob, info: { owner?: string; units: Units; signal?: AbortSignal; deadlineMs?: number }): Promise<AnyJobOut> {
    // (a caller may wait less than the pool's own deadline: the possible-gainer check, which then answers without it)
    const deadlineMs = info.deadlineMs !== undefined && this.deadlineMs !== undefined ? Math.min(info.deadlineMs, this.deadlineMs) : (info.deadlineMs ?? this.deadlineMs);
    const owner = info.owner ?? 'local';
    const parts = partsOf(job);
    if (this.work) {
      const wait = this.work.admit(owner);
      if (wait !== null) throw new RetryLaterError(429, 'rate_limited', `This key has used its share of the measuring for now (heavy measurements on fine traces count the most). Retry after ${wait} s.`, wait);
    }
    // built once, when the first job of the request is accepted: the request's samples and their fingerprint
    let shared: { samples: MeasureSor; fp: string } | null = null;
    const samples = () => (shared ??= ((s) => ({ samples: s, fp: sorFingerprint(s) }))(samplesOf(sor)));
    const exchange = (part: AnyJob) => () => {
      const { samples: sm, fp } = samples();
      return {
        message: { op: 'job', sha256, fp, units: info.units, job: part },
        reply: (raw: Record<string, unknown>) => {
          const m = raw as Reply;
          if (m.need === 'sor') return { post: { sor: sm } };
          if (m.ok && m.out && m.out.op === part.op) return { done: m.out };
          return { fail: new Error('The measurement could not be run: ' + cleanText(m.message ?? 'no result', 200)) };
        },
        // each tool pays as it ends, before its slot frees: what it counted, or its whole tool budget when it was stopped
        // in its worker (its work unknown); a tool that never ran pays nothing
        settled: (o: { ok: true; value: AnyJobOut } | { ok: false; error: Error }) => {
          if (!this.work) return;
          if (o.ok) this.work.charge(owner, jobUnits(o.value));
          else if (o.error instanceof ServiceError && RAN.has(o.error.code)) this.work.charge(owner, jobMaxUnits(part));
        },
      };
    };
    const queueKey = this.fairBy === 'request' ? `${owner}\u0000${++this.requests}` : owner;
    const withdrawn = new WeakSet<Error>();
    const settled = await this.pool.runEach(queueKey, parts.map(exchange), {
      deadlineMs,
      signal: info.signal,
      withdrawn: (why) => {
        const e = new ServiceError(503, 'measure_busy', why === 'deadline' ? `Not measured: this measurement waited ${Math.round((deadlineMs ?? 0) / 1000)} s for a free measure worker. Retry in a few seconds.` : 'Not measured: the request was closed before this measurement started.');
        withdrawn.add(e);
        return e;
      },
    });
    const outs = settled.map((r): AnyJobOut | Error => (r.status === 'fulfilled' ? r.value : (r.reason as Error)));
    // a failure that is not the tool's own (the shutdown, a reply that is not a result) fails the call, as before
    const ownError = (o: Error) => withdrawn.has(o) || (o instanceof ServiceError && RAN.has(o.code));
    const fatal = outs.find((o): o is Error => o instanceof Error && !ownError(o));
    if (fatal) throw fatal;
    if (job.op !== 'measure') {
      if (outs[0] instanceof Error) throw outs[0];
      return outs[0];
    }
    return { op: 'measure', outcomes: outs.map((o): CallOutcome => (o instanceof Error ? { ok: false, error: thrownOf(o), units: 0 } : o.op === 'measure' ? o.outcomes[0] : { ok: false, error: { message: 'not a measurement' }, units: 0 })) };
  }

  /** Work units `owner` has left (for tests); null without a work budget. */
  workLeft(owner: string): number | null {
    return this.work ? this.work.left(owner) : null;
  }

  stats(): { workers: number; busy: number; waiting: number } {
    return this.pool.stats();
  }

  close(): Promise<void> {
    return this.pool.close();
  }
}
