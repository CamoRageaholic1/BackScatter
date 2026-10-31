/**
 * Real wiring of the service dependencies: the SOR parser and the trace analysis (in a worker pool).
 */
import type { Config } from '../config.js';
import { parseSor } from '../sor/parse.js';
import { analyzeTrace, pickFaultEvent } from '../trace/analyze.js';
import { AnalyzerPool } from './analyze-pool.js';
import type { Deps } from './types.js';

export function defaultDeps(config: Config): Deps {
  // Parse + analysis run in worker threads: a crafted file cannot block the event loop.
  const pool = new AnalyzerPool({ size: config.analyze.workers, timeoutMs: config.analyze.timeoutMs, queue: config.analyze.queue, perOwner: config.analyze.perKey });
  return {
    analyzeAsync: (bytes, info) => pool.run(bytes, info),
    close: () => pool.close(),
    parseSor,
    analyzeTrace,
    pickFaultEvent,
  };
}
