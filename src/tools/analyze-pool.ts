/**
 * The worker pool for .sor parse + analysis (analyze-worker.ts), on the shared mechanics in worker-pool.ts: at most `size`
 * files at once, at most `queue` waiting, a hard per-file timeout (the worker is terminated and replaced), and a heap cap
 * per worker. Fair across keys: each owner has at most `perOwner` files in flight (running + waiting; beyond it 429 for
 * that owner only), and waiting files are served round-robin by owner.
 * Failures come back as ServiceErrors: 422 for a bad or too-slow file, 429 / 503 when busy.
 */
import type { Worker } from 'node:worker_threads';
import type { Analysis } from '../store.js';
import { cleanText } from './sanitize.js';
import { ServiceError } from './service.js';
import { WorkerPool } from './worker-pool.js';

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

interface Reply {
  ok?: boolean;
  stage?: string;
  message?: string;
  sor?: unknown;
  trace?: unknown;
}

/** The name and code of what stopped a worker, for the service log only, when they have the plain shape of a name or a code. */
function withWorkerLog(e: ServiceError, err: { message?: unknown; name?: unknown; code?: unknown } | null): ServiceError {
  const name = err && typeof err.name === 'string' && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : null;
  const code = err && typeof err.code === 'string' && /^[A-Z0-9_]{1,60}$/.test(err.code) ? err.code : null;
  e.logFields = { worker_stop: err ? 'error' : 'exit', ...(name ? { worker_error: name } : {}), ...(code ? { worker_code: code } : {}) };
  return e;
}

export class AnalyzerPool {
  private pool: WorkerPool<Analysis>;

  constructor(o: PoolOptions) {
    this.pool = new WorkerPool<Analysis>({
      size: o.size,
      timeoutMs: o.timeoutMs,
      queue: o.queue,
      perOwner: o.perOwner,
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
    return this.pool.run(owner ?? 'local', () => ({
      // copy: the worker gets its own buffer, the caller keeps the original bytes
      message: { ...payload, bytes: new Uint8Array(bytes) },
      reply: (raw) => {
        const m = raw as Reply;
        if (m.ok) return { done: { sor: m.sor, trace: m.trace } as Analysis };
        if (m.stage === 'parse') return { fail: new ServiceError(422, 'unreadable_sor', 'This file could not be read as an OTDR trace file (.sor): ' + cleanText(m.message, 160)) };
        return { fail: new ServiceError(422, 'analysis_failed', 'The trace was read but could not be analyzed: ' + cleanText(m.message, 160)) };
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
