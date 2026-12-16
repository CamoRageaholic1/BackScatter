/**
 * The worker pool for .sor parse + analysis (analyze-worker.ts), on the shared mechanics in worker-pool.ts: at most `size`
 * jobs at once, at most `queue` waiting, a hard per-job timeout (the worker is terminated and replaced), and a heap cap
 * per worker. Fair across keys: each owner has at most `perOwner` jobs in flight (running + waiting; beyond it 429 for
 * that owner only), waiting jobs are served round-robin by owner, and one owner runs at most `runningPerOwner` at once
 * (default size - 1, at least 1), so with two or more workers one key cannot hold them all while another waits.
 * Two kinds of job: one file's parse + analysis (run), and the cable batch's work on traces already analyzed (cable:
 * workbench.ts cableWork), which needs whole analyses and parsed files, as an analysis gives back.
 * Failures come back as ServiceErrors: 422 for a bad or too-slow file or batch, 429 / 503 when busy.
 */
import type { Worker } from 'node:worker_threads';
import type { Analysis } from '../store.js';
import type { Units } from '../units.js';
import { cleanText } from './sanitize.js';
import { ServiceError } from './service.js';
import type { CableComputed, CableEntry, CableWorkArgs } from './workbench.js';
import { WorkerPool } from './worker-pool.js';

export interface PoolOptions {
  size: number;
  timeoutMs: number;
  queue: number;
  /** most jobs one owner (API key) may have running or waiting */
  perOwner?: number;
  /** most jobs one owner may have running at once (default: size - 1, at least 1, so one key cannot hold every worker) */
  runningPerOwner?: number;
  /** heap cap per worker, MB */
  maxHeapMb?: number;
  /** test hook: build a worker (default: analyze-worker next to this module) */
  workerFactory?: () => Worker;
}

interface Reply {
  ok?: boolean;
  stage?: string;
  message?: string;
  sor?: unknown;
  trace?: unknown;
  /** the cable job asks for its next entry */
  need?: number;
  out?: unknown;
}

/** The name and code of what stopped a worker, for the service log only, when they have the plain shape of a name or a code. */
export function withWorkerLog(e: ServiceError, err: { message?: unknown; name?: unknown; code?: unknown } | null): ServiceError {
  const name = err && typeof err.name === 'string' && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : null;
  const code = err && typeof err.code === 'string' && /^[A-Z0-9_]{1,60}$/.test(err.code) ? err.code : null;
  e.logFields = { worker_stop: err ? 'error' : 'exit', ...(name ? { worker_error: name } : {}), ...(code ? { worker_code: code } : {}) };
  return e;
}

export class AnalyzerPool {
  private pool: WorkerPool<Analysis | CableComputed>;
  private timeoutMs: number;

  constructor(o: PoolOptions) {
    this.timeoutMs = o.timeoutMs;
    this.pool = new WorkerPool<Analysis | CableComputed>({
      size: o.size,
      timeoutMs: o.timeoutMs,
      queue: o.queue,
      perOwner: o.perOwner,
      runningPerOwner: o.runningPerOwner ?? Math.max(1, o.size - 1),
      maxHeapMb: o.maxHeapMb ?? 512,
      maxYoungMb: 64,
      worker: 'analyze-worker',
      workerFactory: o.workerFactory,
      errors: {
        timeout: (ms) => new ServiceError(422, 'analysis_timeout', `This file took longer than ${Math.round(ms / 1000)} s to analyze and was rejected.`),
        // a fixed message (SECURITY.md: no stack or internal text in the response); the log gets the error's name and code only
        stopped: (err) => withWorkerLog(new ServiceError(422, 'analysis_failed', 'The analysis stopped on this file.'), err),
        tooMany: (mine, limit) => new ServiceError(429, 'too_many_analyses', `This key already has ${mine} file(s) being analyzed (limit ${limit}). Wait for them to finish.`),
        busy: () => new ServiceError(503, 'analyzer_busy', 'Too many files are being analyzed right now. Retry in a few seconds.'),
      },
    });
  }

  run(bytes: Uint8Array, info: { fileName: string; sha256: string; launchM?: number; owner?: string }): Promise<Analysis> {
    const { owner, ...payload } = info;
    // (a job of this kind settles only with an Analysis: its reply handler below gives nothing else)
    return this.pool.run(owner ?? 'local', () => ({
      // copy: the worker gets its own buffer, the caller keeps the original bytes
      message: { ...payload, bytes: new Uint8Array(bytes) },
      reply: (raw) => {
        const m = raw as Reply;
        if (m.ok) return { done: { sor: m.sor, trace: m.trace } as Analysis };
        if (m.stage === 'parse') return { fail: new ServiceError(422, 'unreadable_sor', 'This file could not be read as an OTDR trace file (.sor): ' + cleanText(m.message, 160)) };
        return { fail: new ServiceError(422, 'analysis_failed', 'The trace was read but could not be analyzed: ' + cleanText(m.message, 160)) };
      },
    })) as Promise<Analysis>;
  }

  /**
   * The cable batch's work (cableWork) on `entries`, in a worker, under the same timeout, caps and turns as a file. The
   * entries cross one at a time, each when the worker asks for it, so no single copy holds the event loop for the whole
   * batch; only analyses, parsed files, ids and lengths cross (no bytes, no owner). The result comes back as plain data.
   */
  async cable(entries: CableEntry[], args: CableWorkArgs, info: { owner: string; units: Units }): Promise<CableComputed> {
    try {
      return (await this.pool.run(info.owner, () => ({
        message: { op: 'cable', count: entries.length, args, units: info.units },
        reply: (raw) => {
          const m = raw as Reply;
          if (typeof m.need === 'number' && Number.isInteger(m.need) && m.need >= 0 && m.need < entries.length) return { post: { entry: entries[m.need] } };
          if (m.ok && m.out && typeof m.out === 'object') return { done: m.out as CableComputed };
          return { fail: new ServiceError(422, 'cable_failed', 'The cable batch could not be worked out: ' + cleanText(m.message ?? 'no result', 160)) };
        },
      }))) as CableComputed;
    } catch (e) {
      // The pool's words are about one file; a batch says so in its own.
      if (e instanceof ServiceError && e.code === 'analysis_timeout') throw new ServiceError(422, 'cable_timeout', `The cable batch took longer than ${Math.round(this.timeoutMs / 1000)} s and was stopped. Send fewer traces at once.`);
      if (e instanceof ServiceError && e.code === 'analysis_failed') throw new ServiceError(422, 'cable_failed', 'The cable batch stopped before it was worked out. Send fewer traces at once.');
      throw e;
    }
  }

  stats(): { workers: number; busy: number; waiting: number } {
    return this.pool.stats();
  }

  close(): Promise<void> {
    return this.pool.close();
  }
}
