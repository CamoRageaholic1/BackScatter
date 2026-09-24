/**
 * Worker thread: parse + analyze one .sor file. Runs off the main thread so a crafted file cannot
 * freeze the service; the pool (analyze-pool.ts) enforces the time and memory limits.
 */
import { parentPort } from 'node:worker_threads';
import { parseSor } from '../sor/parse.js';
import { analyzeTrace } from '../trace/analyze.js';

interface Job {
  id: number;
  bytes: Uint8Array;
  fileName: string;
  sha256: string;
  launchM?: number;
}

const msg = (err: unknown) => String((err as Error)?.message ?? err).slice(0, 300);

parentPort?.on('message', (job: Job) => {
  let sor;
  try {
    sor = parseSor(job.bytes);
  } catch (err) {
    parentPort!.postMessage({ id: job.id, ok: false, stage: 'parse', message: msg(err) });
    return;
  }
  try {
    const trace = analyzeTrace(sor, { fileName: job.fileName, sha256: job.sha256, launchM: job.launchM, keepResult: false });
    parentPort!.postMessage({ id: job.id, ok: true, sor, trace });
  } catch (err) {
    parentPort!.postMessage({ id: job.id, ok: false, stage: 'analyze', message: msg(err) });
  }
});
