/**
 * Real wiring of the service dependencies: the SOR parser and the trace analysis (in a worker pool, which also works out the
 * cable batch), and the jobs on a stored trace's samples, the cursor measurements (in a second worker pool).
 */
import type { Config } from '../config.js';
import { parseSor } from '../sor/parse.js';
import { analyzeTrace, pickFaultEvent } from '../trace/analyze.js';
import { AnalyzerPool } from './analyze-pool.js';
import { MeasurePool } from './measure-pool.js';
import type { Deps } from './types.js';

export function defaultDeps(config: Config): Deps {
  // Parse + analysis run in worker threads: a crafted file cannot block the event loop.
  const pool = new AnalyzerPool({ size: config.analyze.workers, timeoutMs: config.analyze.timeoutMs, queue: config.analyze.queue, perOwner: config.analyze.perKey, runningPerOwner: config.analyze.runningPerKey });
  // So do the cursor measurements, in a pool of their own (uploads and measurements cannot hold each other back).
  const m = config.measure;
  const measures = new MeasurePool({ size: m.workers, timeoutMs: m.timeoutMs, deadlineMs: m.deadlineMs, queue: m.queue, perOwner: m.perKey ?? undefined, runningPerOwner: m.runningPerKey, fairBy: m.fairBy, work: m.work });
  return {
    analyzeAsync: (bytes, info) => pool.run(bytes, info),
    // The cable batch's work runs in the same pool: it needs whole analyses, and it gets a file's timeout and caps.
    cableJob: (entries, args, info) => pool.cable(entries, args, info),
    sampleJob: (sor, sha256, job, info) => measures.run(sor, sha256, job, info),
    close: async () => {
      await Promise.all([pool.close(), measures.close()]);
    },
    parseSor,
    analyzeTrace,
    pickFaultEvent,
  };
}
