/**
 * The worker_threads pool both kinds of off-thread work run on: parse + analysis of an upload (analyze-pool.ts) and the
 * cursor measurements on a stored trace's samples (measure-pool.ts). Each kind gets a pool of its own, so uploads cannot
 * starve measurements or the other way round; this file holds the mechanics they share:
 *
 *  - at most `size` jobs at once (one per worker), at most `queue` waiting; beyond that the kind's busy error (503);
 *  - fair across owners: an owner (API key or signed-in account) has at most `perOwner` jobs in flight (running and
 *    waiting; beyond that the kind's too-many error, 429, for that owner only), waiting jobs are served round-robin by
 *    owner, and an owner runs at most `runningPerOwner` jobs at once (default: no cap beyond `size`);
 *  - a hard timeout per job: the worker is terminated and replaced, and the job gets the kind's timeout error;
 *  - a heap cap per worker; a worker that dies (out of memory, an uncaught error) is replaced and its job gets the kind's
 *    stopped error;
 *  - close(): waiting and running jobs are answered 503 shutting_down and the workers are terminated.
 *
 * A job is a conversation with its worker: the pool posts the job's first message, and every reply for that job id goes
 * to the job's `reply`, which settles it or asks the pool to post another message (the measure kind uses that to send a
 * trace's samples only when the worker does not hold them yet). The timeout covers the whole conversation.
 * Workers are spawned on demand, so a process that never posts a job of a kind never starts its workers.
 */
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { ServiceError } from './service.js';

export interface PoolLimits {
  size: number;
  timeoutMs: number;
  queue: number;
  /** most jobs one owner may have running or waiting */
  perOwner?: number;
  /** most jobs one owner may have running at once (default: size) */
  runningPerOwner?: number;
  /** heap cap per worker, MB: old generation and young generation */
  maxHeapMb: number;
  maxYoungMb: number;
}

/** The errors a kind answers with. Each is a ServiceError (status, code, message) like every other service failure. */
export interface PoolErrors {
  timeout(timeoutMs: number): ServiceError;
  /** the worker died while it held the job: `err` is the worker's uncaught error, or null when it exited (out of memory, killed) */
  stopped(err: { message?: unknown } | null): ServiceError;
  tooMany(mine: number, limit: number): ServiceError;
  busy(): ServiceError;
}

export interface WorkerPoolOptions extends PoolLimits {
  /** the worker module's base name, next to this file (`analyze-worker` loads ./analyze-worker.ts or .js) */
  worker: string;
  /** handed to each worker as `workerData` (plain data) */
  workerData?: Record<string, unknown>;
  errors: PoolErrors;
  /** test hook: build a worker instead of loading `worker` */
  workerFactory?: () => Worker;
}

/** How long the jobs of one runEach() call may wait, and when to stop waiting for them. */
export interface EachOptions {
  /** after this many ms, the call's jobs that have not started are withdrawn */
  deadlineMs?: number;
  /** when it aborts (the caller has gone), the call's jobs that have not started are withdrawn */
  signal?: AbortSignal;
  /** the error a withdrawn job answers (default: the kind's busy error) */
  withdrawn?: (why: 'deadline' | 'gone') => Error;
}

/** What a job's reply handler decides about one message from its worker. */
export type ReplyAction<R> = { done: R } | { fail: Error } | { post: Record<string, unknown> };

/** One job: the first message to post (the pool adds `id`), and the handler for each reply carrying that id. */
export interface Exchange<R> {
  message: Record<string, unknown>;
  reply(m: Record<string, unknown>): ReplyAction<R>;
  /**
   * Called once when the job settles, before its owner's in-flight count drops and before the caller hears of it, so
   * whatever the job costs is booked before the slot it frees can be taken (the measure kind charges its work budget).
   */
  settled?(outcome: { ok: true; value: R } | { ok: false; error: Error }): void;
}

interface Job<R> {
  id: number;
  owner: string;
  exchange: Exchange<R>;
  resolve: (v: R) => void;
  reject: (e: Error) => void;
}

interface Slot<R> {
  worker: Worker;
  job: Job<R> | null;
  timer: NodeJS.Timeout | null;
}

export const shuttingDown = (): ServiceError => new ServiceError(503, 'shutting_down', 'The service is shutting down.');

// Running from source (tsx), the loader hooks do not reach worker threads: register tsx inside the worker first. The
// compiled build (dist/, the image) loads the .js worker directly.
const TSX_BOOT = "const { workerData } = require('node:worker_threads'); import('tsx/esm/api').then((api) => { api.register(); return import(workerData.url); });";

function defaultWorker(o: WorkerPoolOptions): Worker {
  const resourceLimits = { maxOldGenerationSizeMb: o.maxHeapMb, maxYoungGenerationSizeMb: o.maxYoungMb };
  const fromSource = extname(fileURLToPath(import.meta.url)) === '.ts';
  if (fromSource) {
    const url = new URL(`./${o.worker}.ts`, import.meta.url);
    return new Worker(TSX_BOOT, { eval: true, workerData: { ...o.workerData, url: url.href }, resourceLimits });
  }
  return new Worker(new URL(`./${o.worker}.js`, import.meta.url), { workerData: { ...o.workerData }, resourceLimits });
}

export class WorkerPool<R> {
  private slots: Slot<R>[] = [];
  /** per-owner FIFO queues, served round-robin in `order` */
  private queues = new Map<string, Job<R>[]>();
  private order: string[] = [];
  /** running + waiting, per owner */
  private inflight = new Map<string, number>();
  /** running, per owner */
  private running = new Map<string, number>();
  private seq = 0;
  private closed = false;

  constructor(private o: WorkerPoolOptions) {
    if (!(o.size >= 1 && o.queue >= 1 && o.timeoutMs > 0)) throw new RangeError('worker pool: size, queue and timeoutMs must be positive');
  }

  private get waitingCount(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  private get runCap(): number {
    return Math.max(1, Math.min(this.o.size, this.o.runningPerOwner ?? this.o.size));
  }

  /** Next job, round-robin across owners, skipping owners already running their cap (they keep their turn). */
  private takeNext(): Job<R> | null {
    for (let i = 0, n = this.order.length; i < n; i++) {
      const owner = this.order.shift()!;
      const q = this.queues.get(owner);
      if (!q || !q.length) {
        this.queues.delete(owner);
        continue;
      }
      if ((this.running.get(owner) ?? 0) >= this.runCap) {
        this.order.push(owner);
        continue;
      }
      const job = q.shift()!;
      if (q.length) this.order.push(owner);
      else this.queues.delete(owner);
      return job;
    }
    return null;
  }

  private count(map: Map<string, number>, owner: string, by: number): void {
    const n = (map.get(owner) ?? 0) + by;
    if (n <= 0) map.delete(owner);
    else map.set(owner, n);
  }

  private spawn(): Slot<R> {
    const worker = this.o.workerFactory ? this.o.workerFactory() : defaultWorker(this.o);
    const slot: Slot<R> = { worker, job: null, timer: null };
    worker.unref();
    worker.on('message', (m: Record<string, unknown>) => {
      const job = slot.job;
      if (!job || !m || m.id !== job.id) return;
      let act: ReplyAction<R>;
      try {
        act = job.exchange.reply(m);
      } catch (e) {
        act = { fail: e instanceof Error ? e : new Error(String(e)) };
      }
      if ('post' in act) {
        this.send(slot, job, act.post);
        return;
      }
      this.finish(slot);
      if ('done' in act) job.resolve(act.done);
      else job.reject(act.fail);
    });
    const dead = (err: { message?: unknown } | null) => {
      const job = slot.job;
      this.replace(slot);
      if (job) job.reject(this.o.errors.stopped(err));
    };
    worker.on('error', (err: Error) => dead(err ?? {}));
    worker.on('exit', () => {
      if (slot.job) dead(null);
    });
    return slot;
  }

  /** The slot's job is over (settled by its caller next): free the slot and start the next job. */
  private release(slot: Slot<R>): void {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    if (slot.job) this.count(this.running, slot.job.owner, -1);
    slot.job = null;
  }

  private finish(slot: Slot<R>): void {
    this.release(slot);
    slot.worker.unref();
    this.pump();
  }

  private replace(slot: Slot<R>): void {
    this.release(slot);
    const i = this.slots.indexOf(slot);
    if (i >= 0) this.slots.splice(i, 1);
    slot.worker.removeAllListeners();
    slot.worker.terminate().catch(() => undefined);
    this.pump();
  }

  private pump(): void {
    if (this.closed) return;
    while (this.waitingCount) {
      let slot = this.slots.find((s) => !s.job);
      if (!slot && this.slots.length >= this.o.size) return;
      const job = this.takeNext();
      if (!job) return;
      if (!slot) {
        slot = this.spawn();
        this.slots.push(slot);
      }
      this.start(slot, job);
    }
  }

  private start(slot: Slot<R>, job: Job<R>): void {
    slot.job = job;
    this.count(this.running, job.owner, 1);
    slot.worker.ref();
    slot.timer = setTimeout(() => {
      const j = slot.job;
      this.replace(slot);
      j?.reject(this.o.errors.timeout(this.o.timeoutMs));
    }, this.o.timeoutMs);
    this.send(slot, job, job.exchange.message);
  }

  /** Post a message of `job` to its worker. A message that cannot be cloned fails the job, never the caller's stack. */
  private send(slot: Slot<R>, job: Job<R>, msg: Record<string, unknown>): void {
    try {
      slot.worker.postMessage({ id: job.id, ...msg });
    } catch (e) {
      // the worker got nothing: it is still idle and stays in the pool
      queueMicrotask(() => {
        if (slot.job !== job) return;
        this.finish(slot);
        job.reject(e instanceof Error ? e : new Error(String(e)));
      });
    }
  }

  /**
   * Queue a job for `owner`. `exchange` builds the job (its first message and its reply handler) once the job is
   * accepted, so a refused job copies nothing. Refusals and failures are the kind's ServiceErrors.
   */
  run(owner: string, exchange: () => Exchange<R>): Promise<R> {
    const refused = this.admit(owner, 1);
    return refused ? Promise.reject(refused) : this.enqueue(owner, exchange);
  }

  /**
   * Queue `exchanges.length` jobs for `owner`, all or none: the call is refused (rejects with the kind's error) unless every
   * one fits the owner's cap and the queue, so a request split into jobs never half runs. Resolves when every job has
   * settled, with each job's outcome in order; a job's own failure (its timeout, its worker dying) is its outcome, not
   * the call's.
   */
  runEach(owner: string, exchanges: Array<() => Exchange<R>>, opts: EachOptions = {}): Promise<Array<PromiseSettledResult<R>>> {
    // a caller already gone starts nothing
    if (opts.signal?.aborted) {
      const err = opts.withdrawn ? opts.withdrawn('gone') : this.o.errors.busy();
      return Promise.resolve(exchanges.map((): PromiseSettledResult<R> => ({ status: 'rejected', reason: err })));
    }
    const refused = this.admit(owner, exchanges.length);
    if (refused) return Promise.reject(refused);
    const jobs: Array<Job<R>> = [];
    const all = Promise.allSettled(exchanges.map((ex) => this.enqueue(owner, ex, jobs)));
    // Past the deadline, or once the caller has gone, the jobs that have not started leave the queue and answer `why`'s
    // error; a job already running ends as it would have (its own timeout at most).
    const withdraw = (why: 'deadline' | 'gone') => {
      const err = opts.withdrawn ? opts.withdrawn(why) : this.o.errors.busy();
      for (const j of jobs) this.withdraw(j, err);
    };
    const timer = opts.deadlineMs !== undefined ? setTimeout(() => withdraw('deadline'), opts.deadlineMs) : null;
    timer?.unref();
    const onAbort = () => withdraw('gone');
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    return all.finally(() => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    });
  }

  /** Take `job` out of the queue and answer it `err`, if it has not started (a running or settled job is left alone). */
  private withdraw(job: Job<R>, err: Error): void {
    const q = this.queues.get(job.owner);
    const i = q ? q.indexOf(job) : -1;
    if (!q || i < 0) return;
    q.splice(i, 1);
    if (!q.length) {
      this.queues.delete(job.owner);
      this.order = this.order.filter((o) => o !== job.owner);
    }
    job.reject(err);
  }

  /** Why `n` more jobs of `owner` cannot be queued now, or null when they can. */
  private admit(owner: string, n: number): ServiceError | null {
    if (this.closed) return shuttingDown();
    // the owner's own cap first (429 for that owner), as it always was, then the queue (503 for everyone)
    const perOwner = this.o.perOwner ?? Number.MAX_SAFE_INTEGER;
    const mine = this.inflight.get(owner) ?? 0;
    if (mine + n > perOwner) return this.o.errors.tooMany(mine, perOwner);
    // pump() drains the queue onto every free worker it may use, so the jobs waiting are those no free worker could take
    // (all are busy, or their owners are at their running cap). Of the new jobs, as many as this owner can start on free
    // workers now do not wait; the rest must fit in the queue.
    const busy = this.slots.filter((s) => s.job).length;
    const startNow = Math.max(0, Math.min(this.o.size - busy, this.runCap - (this.running.get(owner) ?? 0), n));
    if (this.waitingCount + n - startNow > this.o.queue) return this.o.errors.busy();
    return null;
  }

  private enqueue(owner: string, exchange: () => Exchange<R>, track?: Array<Job<R>>): Promise<R> {
    this.count(this.inflight, owner, 1);
    return new Promise<R>((resolve, reject) => {
      let ex: Exchange<R> | undefined;
      const done = <T>(f: (v: T) => void, ok: boolean) => (v: T) => {
        try {
          ex?.settled?.(ok ? { ok: true, value: v as unknown as R } : { ok: false, error: v as unknown as Error });
        } finally {
          this.count(this.inflight, owner, -1);
          f(v);
        }
      };
      try {
        ex = exchange();
      } catch (e) {
        done(reject, false)(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      const job: Job<R> = { id: ++this.seq, owner, exchange: ex, resolve: done(resolve, true), reject: done(reject, false) };
      track?.push(job);
      const q = this.queues.get(owner);
      if (q) q.push(job);
      else {
        this.queues.set(owner, [job]);
        this.order.push(owner);
      }
      this.pump();
    });
  }

  stats(): { workers: number; busy: number; waiting: number } {
    return { workers: this.slots.length, busy: this.slots.filter((s) => s.job).length, waiting: this.waitingCount };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const q of this.queues.values()) for (const j of q.splice(0)) j.reject(shuttingDown());
    this.queues.clear();
    this.order = [];
    await Promise.all(
      this.slots.splice(0).map((s) => {
        const j = s.job;
        this.release(s);
        j?.reject(shuttingDown());
        s.worker.removeAllListeners();
        return s.worker.terminate().catch(() => undefined);
      }),
    );
  }
}
