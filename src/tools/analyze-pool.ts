/**
 * A small worker_threads pool for .sor parse + analysis: at most `size` files at once, at most
 * `queue` waiting, a hard per-file timeout (the worker is terminated and replaced), and a heap cap per
 * worker. Fair across keys: each owner has at most `perOwner` files in flight (running + waiting;
 * beyond it 429 for that owner only), and waiting files are served round-robin by owner.
 * Failures come back as ServiceErrors: 422 for a bad or too-slow file, 429 / 503 when busy.
 */
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { Analysis } from '../store.js';
import { cleanText } from './sanitize.js';
import { ServiceError } from './service.js';

export interface PoolOptions {
  size: number;
  timeoutMs: number;
  queue: number;
  /** most files one owner (API key) may have running or waiting */
  perOwner?: number;
  /** heap cap per worker, MB */
  maxHeapMb?: number;
  /** test hook: build a worker (default: analyze-worker next to this module) */
  workerFactory?: () => Worker;
}

interface Job {
  id: number;
  owner: string;
  payload: { bytes: Uint8Array; fileName: string; sha256: string; launchM?: number };
  resolve: (a: Analysis) => void;
  reject: (e: Error) => void;
}

interface Slot {
  worker: Worker;
  job: Job | null;
  timer: NodeJS.Timeout | null;
}

// Running from source (tsx), the loader hooks do not reach worker threads: register tsx inside the
// worker first. The compiled build loads the .js worker directly.
const TSX_BOOT = "const { workerData } = require('node:worker_threads'); import('tsx/esm/api').then((api) => { api.register(); return import(workerData.url); });";

function defaultWorker(maxHeapMb: number): Worker {
  const resourceLimits = { maxOldGenerationSizeMb: maxHeapMb, maxYoungGenerationSizeMb: 64 };
  const fromSource = extname(fileURLToPath(import.meta.url)) === '.ts';
  if (fromSource) {
    const url = new URL('./analyze-worker.ts', import.meta.url);
    return new Worker(TSX_BOOT, { eval: true, workerData: { url: url.href }, resourceLimits });
  }
  return new Worker(new URL('./analyze-worker.js', import.meta.url), { resourceLimits });
}

export class AnalyzerPool {
  private slots: Slot[] = [];
  /** per-owner FIFO queues, served round-robin in `order` */
  private queues = new Map<string, Job[]>();
  private order: string[] = [];
  private inflight = new Map<string, number>();
  private seq = 0;
  private closed = false;

  constructor(private o: PoolOptions) {}

  private get waitingCount(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  /** Next job, round-robin across owners. */
  private takeNext(): Job | null {
    for (let i = 0; i < this.order.length; i++) {
      const owner = this.order.shift()!;
      const q = this.queues.get(owner);
      if (!q || !q.length) {
        this.queues.delete(owner);
        continue;
      }
      const job = q.shift()!;
      if (q.length) this.order.push(owner);
      else this.queues.delete(owner);
      return job;
    }
    return null;
  }

  private release(owner: string): void {
    const n = (this.inflight.get(owner) ?? 1) - 1;
    if (n <= 0) this.inflight.delete(owner);
    else this.inflight.set(owner, n);
  }

  private spawn(): Slot {
    const worker = this.o.workerFactory ? this.o.workerFactory() : defaultWorker(this.o.maxHeapMb ?? 512);
    const slot: Slot = { worker, job: null, timer: null };
    worker.unref();
    worker.on('message', (m: { id: number; ok: boolean; stage?: string; message?: string; sor?: unknown; trace?: unknown }) => {
      const job = slot.job;
      if (!job || m.id !== job.id) return;
      this.finish(slot);
      if (m.ok) job.resolve({ sor: m.sor, trace: m.trace } as Analysis);
      else if (m.stage === 'parse') job.reject(new ServiceError(422, 'unreadable_sor', 'This file could not be read as a Telcordia SR-4731 (.sor) trace: ' + cleanText(m.message, 160)));
      else job.reject(new ServiceError(422, 'analysis_failed', 'The trace was read but could not be analyzed: ' + cleanText(m.message, 160)));
    });
    const dead = (why: string) => {
      const job = slot.job;
      this.replace(slot);
      if (job) job.reject(new ServiceError(422, 'analysis_failed', why));
    };
    worker.on('error', (err: Error) => dead('The analysis stopped on this file (' + cleanText(err?.message, 120) + ').'));
    worker.on('exit', () => {
      if (slot.job) dead('The analysis stopped on this file.');
    });
    return slot;
  }

  private finish(slot: Slot): void {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.job = null;
    slot.worker.unref();
    this.pump();
  }

  private replace(slot: Slot): void {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    slot.job = null;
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
      if (!slot && this.slots.length < this.o.size) {
        slot = this.spawn();
        this.slots.push(slot);
      }
      if (!slot) return;
      const job = this.takeNext();
      if (!job) return;
      slot.job = job;
      slot.worker.ref();
      slot.timer = setTimeout(() => {
        const s = slot!;
        const j = s.job;
        this.replace(s);
        j?.reject(new ServiceError(422, 'analysis_timeout', `This file took longer than ${Math.round(this.o.timeoutMs / 1000)} s to analyze and was rejected.`));
      }, this.o.timeoutMs);
      slot.worker.postMessage({ id: job.id, ...job.payload });
    }
  }

  run(bytes: Uint8Array, info: { fileName: string; sha256: string; launchM?: number; owner?: string }): Promise<Analysis> {
    if (this.closed) return Promise.reject(new ServiceError(503, 'shutting_down', 'The service is shutting down.'));
    const owner = info.owner ?? 'local';
    const perOwner = this.o.perOwner ?? Number.MAX_SAFE_INTEGER;
    const mine = this.inflight.get(owner) ?? 0;
    if (mine >= perOwner) {
      return Promise.reject(new ServiceError(429, 'too_many_analyses', `This key already has ${mine} file(s) being analyzed (limit ${perOwner}). Wait for them to finish.`));
    }
    const busy = this.slots.filter((s) => s.job).length;
    if (busy >= this.o.size && this.waitingCount >= this.o.queue) {
      return Promise.reject(new ServiceError(503, 'analyzer_busy', 'Too many files are being analyzed right now. Retry in a few seconds.'));
    }
    this.inflight.set(owner, mine + 1);
    return new Promise<Analysis>((resolve, reject) => {
      const done = <T>(f: (v: T) => void) => (v: T) => {
        this.release(owner);
        f(v);
      };
      const { owner: _o, ...payload } = info;
      void _o;
      // copy: the worker gets its own buffer, the caller keeps the original bytes
      const job: Job = { id: ++this.seq, owner, payload: { ...payload, bytes: new Uint8Array(bytes) }, resolve: done(resolve), reject: done(reject) };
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
    for (const q of this.queues.values()) for (const j of q.splice(0)) j.reject(new ServiceError(503, 'shutting_down', 'The service is shutting down.'));
    this.queues.clear();
    this.order = [];
    await Promise.all(
      this.slots.splice(0).map((s) => {
        if (s.timer) clearTimeout(s.timer);
        s.job?.reject(new ServiceError(503, 'shutting_down', 'The service is shutting down.'));
        s.worker.removeAllListeners();
        return s.worker.terminate().catch(() => undefined);
      }),
    );
  }
}
